#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Mac 端公考 PDF 刷题集批量解析入库工具 (import_pdf_workbooks.py)

兼顾「电子文字版 PDF」与「几百页纯图片扫描版 PDF（如花生600题等）」：
- 文字版 PDF：使用 PyMuPDF 毫秒级逐页提取；
- 纯扫描图片版 PDF：自动调用 macOS 原生 Apple Vision 神经网络离线中文 OCR（多线程并发，零 API 费用，99%+ 识别率）；
- 支持【单本含答案/解析 PDF】、【末尾 11-15.CBADC 紧凑答案表】、【题本 PDF + 解析 PDF 双册自动缝合】；
- 自动与本地 2.19 万道真题库 (question_bank_full_all.db) 碰撞补全缺失答案与官方解析；
- 支持导出标准 .json 题包（传手机一键导入），或直接 --merge-db 合并进 App 的 SQLite 题库与 FTS5 索引！

用法示例：
  # 1. 解析单本含答案的刷题集并直接合并进 App 内置题库
  python3 scripts/import_pdf_workbooks.py \
    --pdf "考公资料/类比推理-聂佳/类比推理刷题第1组（60题）.pdf" \
    --merge-db ./app/assets/question_bank.db

  # 2. 解析「题本 + 解析分册」（支持几百页纯扫描版 PDF 自动走 Apple Vision OCR）
  python3 scripts/import_pdf_workbooks.py \
    --pdf "考公资料/逻辑判断-花生十三/逻辑判断600题题本篇.pdf" \
    --answer-pdf "考公资料/逻辑判断-花生十三/逻辑判断600题解析篇.pdf" \
    --output-json ./scripts/dist/huasheng_luoji_600.json

  # 3. 批量扫描整个「考公资料」文件夹中的文字版刷题集，输出合集 JSON（可选再加 --include-scanned 连扫描版一起跑）
  python3 scripts/import_pdf_workbooks.py \
    --scan-dir "./考公资料" \
    --output-json ./scripts/dist/my_pdf_workbooks.json
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import re
import sqlite3
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import fitz  # PyMuPDF

from build_question_pack import (
    cjk_bigram_segment,
    extract_anchor_keywords,
    infer_taxonomy,
)
from local_ocr_server import ensure_vision_ocr_binary

ROOT = Path(__file__).resolve().parent.parent

SECTION_TITLE_RE = re.compile(
    r"^(?:(20\d{2})\s*年?\s*(?:国考|联考|省考|北京|上海|广东|江苏|浙江|山东|四川|湖北|河南|河北|福建|湖南|安徽|陕西|辽宁|重庆|广西|云南|贵州|江西|山西|吉林|黑龙江|内蒙古|新疆|海南|甘肃|宁夏|青海|天津)[A-Z甲乙丙丁卷类副省地市行政执法乡镇]*.*|(?:套题|第[一二三四五六七八九十\d]+[套组节篇讲]).{0,24})$"
)
MAT_INTRO_RE = re.compile(
    r"^(?:[一二三四五六七八九十]+、)?\s*(?:根据|阅读)(?:所给|以下|上述|下列)?(?:材料|资料|文字|图表|文章).*?回答\s*(\d{1,3})\s*[~～—\-至]\s*(\d{1,3})\s*题"
)
Q_START_RE = re.compile(r"^(?:第\s*)?(\d{1,3})\s*[\.．、]\s*(.+)$")
ANS_HEADER_LINE_RE = re.compile(
    r"^(?:第\s*)?\d{1,3}\s*(?:题|[\.．、\s])\s*(?:【?(?:参考)?答案】?|正确答案)"
)


def strip_leading_exam_tag(text: str) -> str:
    return re.sub(r"^(?:[（\(【\[][^）\)】\]]{2,22}[）\)】\]]\s*)+", "", text or "").strip()


def stem_hash(text: str) -> str:
    norm = re.sub(r"[^\u4e00-\u9fa5a-zA-Z0-9]", "", strip_leading_exam_tag(text))
    return hashlib.md5(norm.encode("utf-8")).hexdigest()[:12]


def infer_module_from_filename(name: str, preferred: Optional[str] = None) -> Optional[str]:
    if preferred and preferred in ("政治理论", "常识判断", "言语理解", "数量关系", "判断推理", "资料分析"):
        return preferred
    if re.search(r"言语|选词|片段|欣说", name):
        return "言语理解"
    if re.search(r"资料|速算", name):
        return "资料分析"
    if re.search(r"判断|逻辑|类比|定义|图推", name):
        return "判断推理"
    if re.search(r"数量|数学|运算", name):
        return "数量关系"
    if re.search(r"政治|时政", name):
        return "政治理论"
    if re.search(r"常识|公基", name):
        return "常识判断"
    return None


def ocr_single_page_apple_vision(pdf_path: str, page_idx: int, ocr_bin: str) -> Tuple[int, str]:
    doc = fitz.open(pdf_path)
    page = doc[page_idx]
    pix = page.get_pixmap(dpi=175, alpha=False)
    img_bytes = pix.tobytes("jpg")
    doc.close()

    with tempfile.NamedTemporaryFile("wb", suffix=".jpg", delete=False, dir="/tmp") as tf:
        tf.write(img_bytes)
        tmp_img = tf.name

    try:
        proc = subprocess.run(
            [ocr_bin, tmp_img],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0 and (proc.stdout or "").strip():
            return page_idx, proc.stdout.strip()
        # 若受沙盒环境限制回退至本机 tesseract 中文引擎
        for tess in ("/opt/homebrew/bin/tesseract", "tesseract"):
            t_proc = subprocess.run(
                [tess, tmp_img, "stdout", "-l", "chi_sim+eng", "--psm", "6"],
                capture_output=True,
                text=True,
                check=False,
            )
            if t_proc.returncode == 0 and (t_proc.stdout or "").strip():
                return page_idx, t_proc.stdout.strip()
        return page_idx, ""
    finally:
        Path(tmp_img).unlink(missing_ok=True)


def extract_pdf_text(
    pdf_path: Path,
    allow_ocr: bool = True,
    max_ocr_pages: Optional[int] = None,
) -> Tuple[str, bool]:
    """返回 (全文文本, 是否为扫描版)"""
    doc = fitz.open(str(pdf_path))
    total_pages = len(doc)
    page_texts: List[str] = []
    total_chars = 0

    for p in range(total_pages):
        txt = doc[p].get_text() or ""
        total_chars += len(txt.strip())
        page_texts.append(txt)
    doc.close()

    if total_chars >= max(60, total_pages * 12):
        return "\n".join(page_texts), False

    if not allow_ocr:
        return "", True

    ocr_bin = str(ensure_vision_ocr_binary())
    limit = min(total_pages, max_ocr_pages) if max_ocr_pages else total_pages
    print(f"  🔍 检测到纯扫描版 PDF《{pdf_path.name}》（共 {total_pages} 页），启动 Mac Apple Vision 并发识别前 {limit} 页...")

    results: Dict[int, str] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futures = [
            pool.submit(ocr_single_page_apple_vision, str(pdf_path), idx, ocr_bin)
            for idx in range(limit)
        ]
        done_cnt = 0
        for fut in concurrent.futures.as_completed(futures):
            p_idx, txt = fut.result()
            results[p_idx] = txt
            done_cnt += 1
            if done_cnt % 20 == 0 or done_cnt == limit:
                print(f"    -> Apple Vision OCR 进度: {done_cnt}/{limit} 页")

    ordered = [results.get(i, "") for i in range(limit)]
    return "\n".join(ordered), True


def clean_lines(raw_text: str) -> List[str]:
    out: List[str] = []
    for raw_ln in raw_text.replace("\r\n", "\n").split("\n"):
        ln = re.sub(r"[ \t\u3000]+", " ", raw_ln).strip()
        if not ln:
            continue
        if re.match(r"^\d{1,4}$", ln):
            continue
        if re.search(r"\.{5,}\s*\d+$", ln):
            continue
        if re.search(r"微信公众号|新浪微博|内部交流讲义|用心帮助每一个认真的你|扫描二维码即可查看|扫码查看视频", ln):
            continue
        if ln in ("花生十三", "粉笔公考", "华图在线", "腰果公考"):
            continue
        out.append(ln)
    return out


def normalize_sec_key(title: str) -> str:
    m = re.search(r"(20\d{2})\s*年?\s*([^\s章节套]{1,8}?[ABC甲乙丙副省地市乡镇]?)", title)
    if m:
        return re.sub(r"\s+", "", f"{m.group(1)}{m.group(2)}")
    return re.sub(r"\s+", "", title)[:16]


def parse_answers_and_explanations(
    lines: List[str],
) -> Tuple[Dict[Tuple[str, int], Tuple[str, str]], Dict[int, Tuple[str, str]]]:
    by_sec: Dict[Tuple[str, int], Tuple[str, str]] = {}
    by_num: Dict[int, Tuple[str, str]] = {}
    cur_sec = "DEFAULT"

    def put_ans(sec: str, qn: int, ans: str, expl: str = "") -> None:
        a = ans.strip().upper()
        if a not in ("A", "B", "C", "D"):
            return
        prev = by_sec.get((sec, qn))
        by_sec[(sec, qn)] = (a, expl.strip() or (prev[1] if prev else ""))
        g_prev = by_num.get(qn)
        if not g_prev or (not g_prev[1] and expl.strip()):
            by_num[qn] = (a, expl.strip() or (g_prev[1] if g_prev else ""))

    i = 0
    while i < len(lines):
        ln = lines[i]
        if len(ln) <= 36 and SECTION_TITLE_RE.match(ln):
            cur_sec = normalize_sec_key(ln)
            i += 1
            continue

        # 同行 11-15. CBADC
        matched_inline = False
        for m in re.finditer(r"(\d{1,3})\s*[-~～—]\s*(\d{1,3})[\.．:：、\s]+([A-Da-d]{2,10})\b", ln):
            s, e, lets = int(m.group(1)), int(m.group(2)), m.group(3).upper()
            if e >= s and (e - s + 1) == len(lets):
                matched_inline = True
                for k, ch in enumerate(lets):
                    put_ans(cur_sec, s + k, ch)
        if matched_inline:
            i += 1
            continue

        # 跨行 11-15. \n CBADC
        m_range = re.match(r"^(\d{1,3})\s*[-~～—]\s*(\d{1,3})[\.．:：、]?$", ln)
        if m_range and i + 1 < len(lines):
            s, e = int(m_range.group(1)), int(m_range.group(2))
            nxt = re.sub(r"\s+", "", lines[i + 1]).upper()
            if re.match(r"^[A-D]{2,10}$", nxt) and (e - s + 1) == len(nxt):
                for k, ch in enumerate(nxt):
                    put_ans(cur_sec, s + k, ch)
                i += 2
                continue

        # 同行多对 1.A 2.B 3.C
        pairs = list(re.finditer(r"(?:^|\s)(\d{1,3})\s*[\.．:：、-]\s*([A-D])(?=\s|$|[，,；;])", ln))
        if len(pairs) >= 3:
            for pm in pairs:
                put_ans(cur_sec, int(pm.group(1)), pm.group(2))

        i += 1

    # 详细解析块：59. 【答案】A \n 【解析】...
    joined = "\n".join(lines)
    detail_re = re.compile(
        r"(?:^|\n)\s*(?:第\s*)?(\d{1,3})\s*(?:题|[\.．、\s])\s*(?:【?(?:参考)?答案】?|正确答案)\s*[：:为是]?\s*([A-D])\b([\s\S]*?)(?=(?:\n\s*(?:第\s*)?\d{1,3}\s*(?:题|[\.．、\s])\s*(?:【?(?:参考)?答案】?|正确答案))|\Z)"
    )
    for dm in detail_re.finditer(joined):
        qn = int(dm.group(1))
        ans = dm.group(2).upper()
        expl = re.sub(r"^\s*【?解析】?\s*[：:]?\s*", "", dm.group(3) or "").strip()[:1800]
        put_ans("DEFAULT", qn, ans, expl)

    return by_sec, by_num


def split_stem_and_options(
    block_text: str,
) -> Optional[Tuple[str, List[Dict[str, Any]], str, str]]:
    working = block_text.strip()
    inline_ans = ""
    inline_expl = ""

    ans_m = re.search(r"(?:【?(?:参考)?答案】?|正确答案)\s*[：:为是]?\s*([A-D])\b([\s\S]*)$", working)
    if ans_m:
        inline_ans = ans_m.group(1).upper()
        inline_expl = re.sub(r"^\s*[。．]?\s*【?解析】?\s*[：:]?\s*", "", ans_m.group(2) or "").strip()
        working = working[: ans_m.start()].strip()

    hits: List[Tuple[str, int, int]] = []
    for m in re.finditer(r"(?:^|[\n\s])([A-D])\s*[\.．、\)]\s*", working):
        full = m.group(0)
        offset = re.search(r"[A-D]", full).start()  # type: ignore[union-attr]
        hits.append((m.group(1), m.start() + offset, m.end()))

    if "ABCD" not in "".join(h[0] for h in hits):
        hits = [(m.group(1), m.start(), m.end()) for m in re.finditer(r"([A-D])\s*[\.．、]", working)]

    idx_d = idx_c = idx_b = idx_a = -1
    for idx in range(len(hits) - 1, -1, -1):
        k = hits[idx][0]
        if idx_d == -1 and k == "D":
            idx_d = idx
        elif idx_d != -1 and idx_c == -1 and k == "C":
            idx_c = idx
        elif idx_c != -1 and idx_b == -1 and k == "B":
            idx_b = idx
        elif idx_b != -1 and idx_a == -1 and k == "A":
            idx_a = idx
            break

    if -1 in (idx_a, idx_b, idx_c, idx_d):
        return None

    chosen = [hits[idx_a], hits[idx_b], hits[idx_c], hits[idx_d]]
    stem = working[: chosen[0][1]].strip()
    if len(stem) < 3:
        return None

    options: List[Dict[str, Any]] = []
    for idx, (key, _m_start, t_start) in enumerate(chosen):
        end_pos = chosen[idx + 1][1] if idx < 3 else len(working)
        opt_txt = re.sub(r"\s+", " ", working[t_start:end_pos]).strip()
        if not opt_txt:
            return None
        options.append({"key": key, "text": opt_txt, "image": None})

    return stem, options, inline_ans, inline_expl


def load_reference_bank_index() -> Dict[str, Tuple[str, str, str]]:
    """加载本地开源全量库以自动反查补全纯题本缺失的答案和官方解析"""
    ref_map: Dict[str, Tuple[str, str, str]] = {}
    for cand in [
        ROOT / "scripts" / "dist" / "question_bank_full_all.db",
        ROOT / "app" / "assets" / "question_bank.db",
    ]:
        if cand.exists():
            conn = sqlite3.connect(str(cand))
            for stem, ans, expl, tips in conn.execute(
                "SELECT stem, answer, official_analysis, fast_tips FROM real_questions"
            ):
                fp = stem_hash(stem or "")
                if fp not in ref_map:
                    ref_map[fp] = (ans or "", expl or "", tips or "")
            conn.close()
            break
    return ref_map


def parse_workbook_pair(
    q_pdf: Path,
    a_pdf: Optional[Path] = None,
    preferred_module: Optional[str] = None,
    allow_ocr: bool = True,
    max_ocr_pages: Optional[int] = None,
    ref_index: Optional[Dict[str, Tuple[str, str, str]]] = None,
) -> List[Dict[str, Any]]:
    main_text, _ = extract_pdf_text(q_pdf, allow_ocr=allow_ocr, max_ocr_pages=max_ocr_pages)
    if not main_text.strip():
        return []

    ans_text = ""
    if a_pdf and a_pdf.exists():
        ans_text, _ = extract_pdf_text(a_pdf, allow_ocr=allow_ocr, max_ocr_pages=max_ocr_pages)

    source_label = q_pdf.stem
    mod_hint = infer_module_from_filename(source_label, preferred_module)

    q_lines = clean_lines(main_text)
    all_ans_lines = clean_lines(f"{main_text}\n{ans_text}")
    by_sec, by_num = parse_answers_and_explanations(all_ans_lines)

    cur_sec_key = "DEFAULT"
    cur_sec_title = source_label
    active_mat: Optional[Tuple[str, str, int, int]] = None  # (id, text, start_q, end_q)

    parsed_items: List[Dict[str, Any]] = []
    seen_fp = set()

    i = 0
    while i < len(q_lines):
        ln = q_lines[i]
        if ln == "参考答案" or ANS_HEADER_LINE_RE.match(ln):
            i += 1
            continue

        if len(ln) <= 36 and SECTION_TITLE_RE.match(ln):
            cur_sec_key = normalize_sec_key(ln)
            cur_sec_title = f"{source_label} · {ln}"
            active_mat = None
            i += 1
            continue

        mat_m = MAT_INTRO_RE.match(ln)
        if mat_m:
            sq, eq = int(mat_m.group(1)), int(mat_m.group(2))
            mat_buf: List[str] = []
            i += 1
            while i < len(q_lines):
                peek = q_lines[i]
                qm = Q_START_RE.match(peek)
                if qm and int(qm.group(1)) == sq:
                    break
                if SECTION_TITLE_RE.match(peek):
                    break
                mat_buf.append(peek)
                i += 1
            if mat_buf:
                mtxt = "\n".join(mat_buf).strip()
                active_mat = (f"pdf_mat_{stem_hash(mtxt)}", mtxt, sq, eq)
            continue

        qm = Q_START_RE.match(ln)
        if qm:
            q_num = int(qm.group(1))
            buf = [qm.group(2)]
            i += 1
            while i < len(q_lines):
                peek = q_lines[i]
                if (
                    peek == "参考答案"
                    or ANS_HEADER_LINE_RE.match(peek)
                    or (len(peek) <= 36 and SECTION_TITLE_RE.match(peek))
                    or MAT_INTRO_RE.match(peek)
                ):
                    break
                if Q_START_RE.match(peek) and re.search(r"[A-D]\s*[\.．、\)]", "\n".join(buf)):
                    break
                buf.append(peek)
                i += 1

            res = split_stem_and_options("\n".join(buf))
            if not res:
                continue
            stem, options, inline_ans, inline_expl = res
            fp = stem_hash(stem)
            if fp in seen_fp:
                continue
            seen_fp.add(fp)

            mat_id = mat_txt = None
            if active_mat and active_mat[2] <= q_num <= active_mat[3]:
                mat_id, mat_txt = active_mat[0], active_mat[1]

            sec_hit = by_sec.get((cur_sec_key, q_num))
            glob_hit = by_num.get(q_num) if (cur_sec_key == "DEFAULT" or not by_sec) else None

            answer = (inline_ans or (sec_hit[0] if sec_hit else "") or (glob_hit[0] if glob_hit else "")).upper()
            analysis = inline_expl or (sec_hit[1] if sec_hit else "") or (glob_hit[1] if glob_hit else "")
            fast_tips = ""

            if ref_index and fp in ref_index:
                r_ans, r_expl, r_tips = ref_index[fp]
                if not answer and r_ans:
                    answer = r_ans
                if not analysis and r_expl:
                    analysis = r_expl
                if r_tips:
                    fast_tips = r_tips

            final_mod = mod_hint or ("资料分析" if mat_txt else ("言语理解" if "____" in stem or "横线" in stem else "判断推理"))
            if len(stem) <= 28 and re.search(r"[:：∶]", stem) and not mod_hint:
                final_mod = "判断推理"

            opts_str = " ".join(f"{o['key']}.{o['text']}" for o in options)
            cat_l2, mother_l3 = infer_taxonomy(final_mod, f"{mat_txt or ''}\n{stem}", opts_str)
            if final_mod == "判断推理" and len(stem) <= 28 and re.search(r"[:：∶]", stem):
                cat_l2, mother_l3 = "类比推理", "语义逻辑与语法关系"

            anchors = extract_anchor_keywords(final_mod, cat_l2, mother_l3, stem, options)
            ym = re.search(r"(20\d{2})", cur_sec_title)
            year = int(ym.group(1)) if ym else 2026

            parsed_items.append(
                {
                    "qid": f"pdf_{fp}",
                    "source_exam": cur_sec_title,
                    "year": year,
                    "province": "联考" if "联考" in cur_sec_title else "刷题集",
                    "module_l1": final_mod,
                    "category_l2": cat_l2,
                    "mother_type_l3": mother_l3,
                    "material_id": mat_id,
                    "material_text": mat_txt,
                    "stem": stem,
                    "options": options,
                    "answer": answer if answer in ("A", "B", "C", "D") else "",
                    "official_analysis": analysis or (f"参考答案：{answer}（源自《{source_label}》第{q_num}题）" if answer else ""),
                    "fast_tips": fast_tips,
                    "anchor_keywords": anchors,
                }
            )
            continue

        i += 1

    return parsed_items


def merge_questions_into_sqlite(db_path: Path, items: List[Dict[str, Any]]) -> Tuple[int, int]:
    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()
    added = 0
    for rec in items:
        if not rec.get("stem"):
            continue
        cur.execute(
            """
            INSERT OR REPLACE INTO real_questions (
                qid, source_exam, year, province,
                module_l1, category_l2, mother_type_l3,
                material_id, material_text, material_images_json,
                stem, stem_images_json, options_json,
                answer, official_analysis, fast_tips, anchor_keywords
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, '[]', ?, ?, ?, ?, ?)
            """,
            (
                rec["qid"],
                rec["source_exam"],
                rec["year"],
                rec["province"],
                rec["module_l1"],
                rec["category_l2"],
                rec["mother_type_l3"],
                rec.get("material_id"),
                rec.get("material_text"),
                rec["stem"],
                json.dumps(rec["options"], ensure_ascii=False),
                rec.get("answer") or "",
                rec.get("official_analysis") or "",
                rec.get("fast_tips") or "",
                rec.get("anchor_keywords") or "",
            ),
        )
        cur.execute("DELETE FROM real_questions_fts WHERE qid = ?", (rec["qid"],))
        seg_body = (
            f"{rec['anchor_keywords']} {rec['mother_type_l3']} "
            f"{cjk_bigram_segment(rec['stem'][:190])} "
            f"{cjk_bigram_segment(rec['anchor_keywords'][:100])}"
        )
        cur.execute(
            "INSERT INTO real_questions_fts (qid, seg_body) VALUES (?, ?)",
            (rec["qid"], seg_body),
        )
        added += 1

    total = cur.execute("SELECT COUNT(*) FROM real_questions").fetchone()[0]
    cur.executemany(
        "INSERT OR REPLACE INTO pack_meta (key, value) VALUES (?, ?)",
        [
            ("pack_name", f"内置真题与PDF融合大库 ({total}题)"),
            ("question_count", str(total)),
        ],
    )
    conn.commit()
    conn.execute("PRAGMA journal_mode = DELETE;")
    conn.execute("VACUUM;")
    conn.close()
    return added, total


def main() -> None:
    parser = argparse.ArgumentParser(description="公考 PDF 刷题集解析入库工具")
    parser.add_argument("--pdf", type=str, help="单个题本或合订本 PDF 路径")
    parser.add_argument("--answer-pdf", type=str, default=None, help="可选配套答案/解析 PDF 路径")
    parser.add_argument("--scan-dir", type=str, default=None, help="批量扫描整个目录内的 PDF 刷题集")
    parser.add_argument("--module", type=str, default=None, help="强制指定模块（如 言语理解/资料分析/判断推理）")
    parser.add_argument("--include-scanned", action="store_true", help="批量扫描目录时是否同时跑纯图片扫描版 PDF 的 OCR")
    parser.add_argument("--max-ocr-pages", type=int, default=None, help="扫描版 PDF 最大 OCR 页数限制（测试用）")
    parser.add_argument("--only-with-answer", action="store_true", help="仅保留成功匹配了 A/B/C/D 标准答案的题目")
    parser.add_argument("--output-json", type=str, default=None, help="导出为标准 .json 题库文件路径")
    parser.add_argument("--merge-db", type=str, default=None, help="直接增量合并写入目标 SQLite .db 文件路径")
    args = parser.parse_args()

    ref_index = load_reference_bank_index()
    all_extracted: List[Dict[str, Any]] = []

    if args.pdf:
        q_path = Path(args.pdf)
        a_path = Path(args.answer_pdf) if args.answer_pdf else None
        items = parse_workbook_pair(
            q_path,
            a_path,
            preferred_module=args.module,
            allow_ocr=True,
            max_ocr_pages=args.max_ocr_pages,
            ref_index=ref_index,
        )
        with_ans = sum(1 for x in items if x["answer"])
        print(f"✅ 《{q_path.name}》解析完成：共提取 {len(items)} 题（已匹配答案 {with_ans} 题）")
        all_extracted.extend(items)

    elif args.scan_dir:
        scan_root = Path(args.scan_dir)
        pdf_files = sorted(scan_root.rglob("*.pdf"))
        for pf in pdf_files:
            if re.search(r"计划表|答案|解析篇|笔记", pf.name):
                continue
            items = parse_workbook_pair(
                pf,
                None,
                preferred_module=args.module,
                allow_ocr=args.include_scanned,
                max_ocr_pages=args.max_ocr_pages,
                ref_index=ref_index,
            )
            if items:
                with_ans = sum(1 for x in items if x["answer"])
                print(f"  📘 《{pf.name}》 -> 提取 {len(items)} 题（带答案 {with_ans} 题）")
                all_extracted.extend(items)

    # 去重
    deduped: Dict[str, Dict[str, Any]] = {}
    for it in all_extracted:
        if args.only_with_answer and not it.get("answer"):
            continue
        qid = it["qid"]
        prev = deduped.get(qid)
        if not prev or (not prev.get("official_analysis") and it.get("official_analysis")):
            deduped[qid] = it

    final_list = list(deduped.values())
    print(f"\n📊 汇总去重后共获得有效题目：{len(final_list)} 道（带答案 {sum(1 for x in final_list if x.get('answer'))} 道）")

    if args.output_json:
        out_p = Path(args.output_json)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps(final_list, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"💾 已导出 JSON 题包 -> {out_p} ({out_p.stat().st_size / 1024:.1f} KB)")

    if args.merge_db and final_list:
        db_p = Path(args.merge_db)
        added, total = merge_questions_into_sqlite(db_p, final_list)
        print(f"🚀 已增量并入 SQLite 题库 {db_p}：写入 {added} 道，当前库总题量 {total} 道！")


if __name__ == "__main__":
    main()
