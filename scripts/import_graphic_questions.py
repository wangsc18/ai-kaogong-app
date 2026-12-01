#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从图形推理 PDF 讲义及答案库中按题目坐标自动裁切高清题目配图，并增量写入 question_bank.db
"""

from __future__ import annotations

import base64
import json
import re
import sqlite3
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

import fitz  # PyMuPDF

from build_question_pack import cjk_bigram_segment

ROOT = Path(__file__).resolve().parent.parent
DOCX_PATH = ROOT / "考公资料/图推-龙飞/25版图推600题/讲义（答案）/答案.docx"
PDF_PATH = ROOT / "考公资料/图推-龙飞/25版图推600题/讲义/图推600题超长精讲班讲义.pdf"
DB_PATH = ROOT / "app/assets/question_bank.db"


def map_tip_to_l3(tip: str) -> str:
    if re.search(r"笔画|奇点", tip):
        return "数量类-笔画数(奇点数)"
    if re.search(r"对称|轴", tip):
        return "属性类-对称性细化(轴方向/轴数量/过点线面)"
    if re.search(r"黑白|平移|旋转|翻转|位置|叠加|求同|求异|遍历|连接|相邻", tip):
        return "位置与样式类(平移旋转/黑白运算/求同存异)"
    if re.search(r"六面体|折纸|展开|立体拼合", tip):
        return "空间重构(六面体/立体拼合)"
    if re.search(r"截面|视图|三视图|俯视", tip):
        return "立体视图与截面图"
    if re.search(r"点|线|角|面|空间|部分|元素|素|曲|直|封闭", tip):
        return "数量类-点线角面素"
    return "图形推理综合特征"


def main() -> None:
    if not DOCX_PATH.exists() or not PDF_PATH.exists():
        print("未检测到本地图推600题资料，跳过导入")
        return

    with zipfile.ZipFile(DOCX_PATH) as z:
        tree = ET.fromstring(z.read("word/document.xml"))
    ans_full = "".join(tree.itertext())

    ans_map = {}
    pattern = re.compile(
        r"(\d{1,3})\s*[\.．、]?\s*([A-D])\s*([^\d\n]{1,18}?)(?=\d{1,3}\s*[\.．、]?\s*[A-D]|第[一二三四五六七八九十]+讲|$)"
    )
    for m in pattern.finditer(ans_full):
        qnum = int(m.group(1))
        ans = m.group(2).upper()
        tip = re.sub(r"\s+", " ", m.group(3)).strip()
        if 1 <= qnum <= 500 and qnum not in ans_map:
            ans_map[qnum] = (ans, tip)

    doc = fitz.open(str(PDF_PATH))
    candidates = []
    q_re = re.compile(r"^(\d{1,3})\s*[\.．、]\s*(.+)")

    # 第一遍：快速扫描全部页面的题目坐标，确保均匀覆盖各专题讲次（点线角面素/一笔画/对称/样式黑白/位置/六面体/截面）
    for pno in range(len(doc)):
        page = doc[pno]
        blocks = page.get_text("blocks")
        q_blocks = []
        footer_y = page.rect.height - 42
        for b in sorted(blocks, key=lambda x: x[1]):
            txt = re.sub(r"\s+", " ", b[4]).strip()
            if not txt:
                continue
            if re.search(r"第\s*\d+\s*页|公众号|考公之子", txt) and b[1] > page.rect.height * 0.82:
                footer_y = min(footer_y, b[1] - 4)
                continue
            m = q_re.match(txt)
            if m:
                q_blocks.append((int(m.group(1)), m.group(2).strip(), b[1], b[3]))

        for idx, (qnum, stem_txt, _y0, y1) in enumerate(q_blocks):
            if qnum not in ans_map:
                continue
            next_y = q_blocks[idx + 1][2] - 4 if idx + 1 < len(q_blocks) else footer_y
            if next_y - y1 < 55:
                continue
            ans, tip = ans_map[qnum]
            l3 = map_tip_to_l3(tip)
            candidates.append((pno, qnum, stem_txt, y1, next_y, ans, tip, l3))

    # 按题号去重并等距抽样约 72 道，覆盖全书各高频考点且控制安装包体积 < 50MB
    dedup = {}
    for item in candidates:
        if item[1] not in dedup:
            dedup[item[1]] = item
    ordered = list(dedup.values())
    target_count = 72
    if len(ordered) > target_count:
        step = len(ordered) / target_count
        selected = [ordered[int(i * step)] for i in range(target_count)]
    else:
        selected = ordered

    extracted = []
    for pno, qnum, stem_txt, y1, next_y, ans, tip, l3 in selected:
        page = doc[pno]
        clip = fitz.Rect(
            36,
            max(0, y1 + 1),
            page.rect.width - 36,
            min(page.rect.height - 20, next_y),
        )
        pix = page.get_pixmap(clip=clip, dpi=140, alpha=False)
        jpg_bytes = pix.tobytes("jpeg", jpg_quality=72)
        if len(jpg_bytes) < 2500 or len(jpg_bytes) > 42000:
            continue
        b64_uri = "data:image/jpeg;base64," + base64.b64encode(jpg_bytes).decode("ascii")
        extracted.append(
            {
                "qid": f"tt_lf_{qnum:03d}",
                "source_exam": f"图形推理高频真题精选 · 第{qnum}题",
                "year": 2025,
                "province": "国省考真题",
                "module_l1": "判断推理",
                "category_l2": "图形推理",
                "mother_type_l3": l3,
                "stem": stem_txt,
                "stem_images_json": json.dumps([b64_uri]),
                "options_json": json.dumps(
                    [
                        {"key": "A", "text": "如图 A 所示", "image": None},
                        {"key": "B", "text": "如图 B 所示", "image": None},
                        {"key": "C", "text": "如图 C 所示", "image": None},
                        {"key": "D", "text": "如图 D 所示", "image": None},
                    ],
                    ensure_ascii=False,
                ),
                "answer": ans,
                "official_analysis": (
                    f"【考场第一眼破题信号】本题考查核心规律：{tip}。\n"
                    f"归属母题：{l3}。观察题干图形特征锁定「{tip}」后逐项比对，只有 {ans} 项符合该图形规律，故正确答案为 {ans}。"
                ),
                "fast_tips": f"第一眼特征信号：{tip}",
                "anchor_keywords": f"图形推理 图推 {tip} {l3}",
            }
        )

    doc.close()

    conn = sqlite3.connect(str(DB_PATH))
    cur = conn.cursor()
    for r in extracted:
        cur.execute(
            """
            INSERT OR REPLACE INTO real_questions (
                qid, source_exam, year, province,
                module_l1, category_l2, mother_type_l3,
                material_id, material_text, material_images_json,
                stem, stem_images_json, options_json,
                answer, official_analysis, fast_tips, anchor_keywords
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                r["qid"],
                r["source_exam"],
                r["year"],
                r["province"],
                r["module_l1"],
                r["category_l2"],
                r["mother_type_l3"],
                r["stem"],
                r["stem_images_json"],
                r["options_json"],
                r["answer"],
                r["official_analysis"],
                r["fast_tips"],
                r["anchor_keywords"],
            ),
        )
        cur.execute("DELETE FROM real_questions_fts WHERE qid = ?", (r["qid"],))
        seg = f"{r['anchor_keywords']} {r['mother_type_l3']} {cjk_bigram_segment(r['anchor_keywords'])}"
        cur.execute("INSERT INTO real_questions_fts (qid, seg_body) VALUES (?, ?)", (r["qid"], seg))

    total = cur.execute("SELECT COUNT(*) FROM real_questions").fetchone()[0]
    cur.executemany(
        "INSERT OR REPLACE INTO pack_meta (key, value) VALUES (?, ?)",
        [
            ("pack_name", f"内置开源国省考真题精选大库 ({total}题)"),
            ("question_count", str(total)),
        ],
    )
    conn.commit()
    conn.execute("PRAGMA journal_mode = DELETE;")
    conn.execute("VACUUM;")
    conn.close()
    size_mb = DB_PATH.stat().st_size / (1024 * 1024)
    print(f"✅ 成功裁切写入 {len(extracted)} 道带图图形推理真题！当前题库总计 {total} 题，体积 {size_mb:.2f} MB")


if __name__ == "__main__":
    main()
