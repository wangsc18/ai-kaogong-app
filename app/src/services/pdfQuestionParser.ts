import { callModelEndpoint, extractFirstJsonObject, ImageInputPayload } from '../ai/aiClient';
import { PdfBankPageExtractionOutput } from '../components/PdfExtractorWebView';
import { loadAISettings } from '../db/database';
import { matchOriginalRealQuestion } from '../engine/recommender';
import { extractTextViaFallbackOcr } from './ocrFallbackService';
import { normalizeModuleL1 } from '../taxonomy/kaogongTaxonomy';
import { ModuleL1, QuestionOption, RealQuestion } from '../types/models';

export interface PdfQuestionParseResult {
  questions: RealQuestion[];
  withAnswerCount: number;
  withAnalysisCount: number;
  backfilledFromLocalBankCount: number;
  sourceLabel: string;
}

const TAXONOMY_RULES: Array<{
  mod: ModuleL1;
  re: RegExp;
  l2: string;
  l3: string;
}> = [
  // 资料分析
  { mod: '资料分析', re: /占.{0,18}比重.{0,12}(上升|下降|高|低|多|少).{0,8}百分点/, l2: '比重问题', l3: '两期比重差' },
  { mod: '资料分析', re: /(占.{0,15}比重|占比).{0,10}(上年|基期|前年)/, l2: '比重问题', l3: '基期比重' },
  { mod: '资料分析', re: /(占.{0,18}比重|占比)/, l2: '比重问题', l3: '现期比重与部分整体' },
  { mod: '资料分析', re: /(上半年|全年|累计|合计|进出口总额).{0,20}(增速|增长率)/, l2: '增长率', l3: '混合增长率(盐水法)' },
  { mod: '资料分析', re: /(隔年|两年平均|比20\d\d年增长.{0,6}%)/, l2: '增长率', l3: '间隔增长率' },
  { mod: '资料分析', re: /(年均增长率|年均增速)/, l2: '增长率', l3: '年均增长率' },
  { mod: '资料分析', re: /(增速|增长率).{0,12}(最快|最高|最大|排序|超过\d+%)/, l2: '增长率', l3: '增长率计算与比较' },
  { mod: '资料分析', re: /(同比|比上年).{0,8}(增加|减少|多|少|增长量|增量).{0,10}(最多|最大|最少|排序)/, l2: '增长量', l3: '增长量大小比较(大大则大/百化分)' },
  { mod: '资料分析', re: /(同比|比上年).{0,8}(增加|减少|增长了约|增量).{0,8}(多少|约)/, l2: '增长量', l3: '现期增长量计算(415/百化分)' },
  { mod: '资料分析', re: /(年均增加|年均增长量|平均每年增加)/, l2: '增长量', l3: '年均增长量' },
  { mod: '资料分析', re: /(平均每|人均|户均|均价|单位面积).{0,15}(上升|下降|增长|减少).{0,6}%/, l2: '平均数与倍数', l3: '平均数增长率' },
  { mod: '资料分析', re: /(平均每|人均|户均|均价|单价)/, l2: '平均数与倍数', l3: '现期与基期平均数' },
  { mod: '资料分析', re: /是.{0,15}的.{0,6}倍/, l2: '平均数与倍数', l3: '现期与基期倍数' },
  { mod: '资料分析', re: /(能够从上述资料中推出|不能从上述资料中推出|下列说法正确|下列说法错误)/, l2: '综合分析', l3: '综合判断正误题' },
  // 判断推理
  { mod: '判断推理', re: /(六面体|折成|展开图|纸盒外表面)/, l2: '图形推理', l3: '空间重构(六面体/立体拼合)' },
  { mod: '判断推理', re: /(截面|剖面|三视图|俯视图|主视图)/, l2: '图形推理', l3: '立体视图与截面图' },
  { mod: '判断推理', re: /(从所给的四个选项中|填入问号处|把下面的六个图形分为两类)/, l2: '图形推理', l3: '图形推理综合特征' },
  { mod: '判断推理', re: /(前提|假设|补充哪项|支持上述论证的必要条件)/, l2: '逻辑判断', l3: '加强论证-搭桥与必要前提' },
  { mod: '判断推理', re: /(削弱|质疑|反驳)/, l2: '逻辑判断', l3: '削弱论证(拆桥/因果倒置/他因)' },
  { mod: '判断推理', re: /(支持|加强|佐证)/, l2: '逻辑判断', l3: '加强论证-补充论据' },
  { mod: '判断推理', re: /(只有一句为真|只有一句为假|真话|假话|由此可以推出)/, l2: '逻辑判断', l3: '翻译推理与真假分析' },
  { mod: '判断推理', re: /(属于|不属于|符合|不符合).{1,14}(定义|概念|效应|现象|法则|原理)/, l2: '定义判断', l3: '单定义与多定义关键要件匹配' },
  { mod: '判断推理', re: /∶|：|相当于|之于/, l2: '类比推理', l3: '语义逻辑与语法关系' },
  // 言语理解
  { mod: '言语理解', re: /依次填入(画横线|划横线|横线)?(部分|处)?最恰当/, l2: '逻辑填空', l3: '实词与高频成语语境辨析' },
  { mod: '言语理解', re: /填入(画横线|划横线|横线)(部分|处)?最恰当的一项/, l2: '语句表达', l3: '语句衔接(居中/居末搭桥)' },
  { mod: '言语理解', re: /(排序最恰当|排列最恰当|①.*②.*③)/, l2: '语句表达', l3: '语句排序(首尾句/指代捆绑)' },
  { mod: '言语理解', re: /(接下来最可能讲|后文最可能论述)/, l2: '语句表达', l3: '接语选择题(尾句核心落脚点)' },
  { mod: '言语理解', re: /(最适合做这段文字标题|最佳标题)/, l2: '片段阅读', l3: '标题选择题' },
  { mod: '言语理解', re: /(与这段文字文意相符|不相符|下列说法正确|理解不准确)/, l2: '片段阅读', l3: '细节判断题(防无中生有/偷换概念)' },
  { mod: '言语理解', re: /(意在说明|意在强调|主要说明|主旨|这段文字重在)/, l2: '片段阅读', l3: '中心理解题(转折/因果/必要条件)' },
  // 数量关系
  { mod: '数量关系', re: /(甲、乙|单独完成|合作|工程|效率|工期)/, l2: '数学运算', l3: '工程问题(特值赋值法)' },
  { mod: '数量关系', re: /(速度|相向而行|追及|相遇|顺水|逆水|千米\/小时)/, l2: '数学运算', l3: '行程问题(相遇追及/流水行船)' },
  { mod: '数量关系', re: /(利润|打折|定价|成本|售价|折扣)/, l2: '数学运算', l3: '经济利润问题' },
  { mod: '数量关系', re: /(概率|不同选法|排列|组合|分给)/, l2: '数学运算', l3: '排列组合与概率问题' },
  { mod: '数量关系', re: /(都参加|至少参加一项|都不参加)/, l2: '数学运算', l3: '容斥原理(两集合/三集合公式)' },
  { mod: '数量关系', re: /(三角形|正方形|圆形|面积|周长|体积|表面积)/, l2: '数学运算', l3: '几何问题' },
  { mod: '数量关系', re: /(年龄|岁数)/, l2: '数学运算', l3: '年龄问题(代入排除/年龄差不变)' },
  { mod: '数量关系', re: /(至少.{0,8}才能保证)/, l2: '数学运算', l3: '最值问题(最不利构造/数列构造)' },
  // 政治理论 & 常识
  { mod: '政治理论', re: /(新质生产力|高质量发展|现代化产业体系)/, l2: '创新理论与经济', l3: '新质生产力与高质量发展' },
  { mod: '政治理论', re: /(二十届三中全会|进一步全面深化改革|中国式现代化)/, l2: '重大会议公报', l3: '进一步全面深化改革与中国式现代化' },
  { mod: '政治理论', re: /(自我革命|全面从严治党|八项规定|党的领导)/, l2: '党建与自我革命', l3: '党的自我革命与全面从严治党' },
  { mod: '常识判断', re: /(宪法|民法典|刑法|行政复议|行政处罚|行政诉讼)/, l2: '法律常识', l3: '宪法行政法与民刑新法' },
  { mod: '常识判断', re: /(古诗|诗词|朝代|历史事件|二十四节气)/, l2: '人文历史', l3: '中国古代史与传统文化常识' },
];

const DEFAULT_TAXONOMY: Record<ModuleL1, { l2: string; l3: string }> = {
  政治理论: { l2: '重大会议公报', l3: '重要中央会议精神原文辨析' },
  常识判断: { l2: '科技与生活', l3: '前沿科技成果与理化生常识' },
  言语理解: { l2: '片段阅读', l3: '中心理解题(转折/因果/必要条件)' },
  数量关系: { l2: '数学运算', l3: '方程与倍数特性综合' },
  判断推理: { l2: '逻辑判断', l3: '削弱论证(拆桥/因果倒置/他因)' },
  资料分析: { l2: '基期与现期', l3: '基期量计算(截位/假设分配)' },
};

const STOP_FOUR_CHARS = new Set([
  '这段文字', '最恰当的', '依次填入', '画横线部', '划横线部', '下列说法',
  '不能推出', '可以推出', '由此可知', '上述材料', '上年同期', '同比增长',
  '百分点是', '四个选项', '属于上述', '符合上述', '逻辑关系',
]);

function stripLeadingExamTag(text: string): string {
  return text.replace(/^(?:[（\(【\[][^）\)】\]]{2,20}[）\)】\]]\s*)+/, '').trim();
}

function simpleHash(str: string): string {
  const norm = stripLeadingExamTag(str).replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  let h1 = 0xdeadbeef ^ norm.length;
  let h2 = 0x41c6ce57 ^ norm.length;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function inferModuleFromFilename(fileName: string, preferred?: ModuleL1 | '自动识别'): ModuleL1 | null {
  if (preferred && preferred !== '自动识别') return preferred;
  if (/言语|选词|片段|欣说/.test(fileName)) return '言语理解';
  if (/资料|速算/.test(fileName)) return '资料分析';
  if (/判断|逻辑|类比|定义|图推/.test(fileName)) return '判断推理';
  if (/数量|数学|运算/.test(fileName)) return '数量关系';
  if (/政治|时政/.test(fileName)) return '政治理论';
  if (/常识|公基/.test(fileName)) return '常识判断';
  return null;
}

function classifyQuestion(
  stem: string,
  materialText: string | null,
  options: QuestionOption[],
  fileHintMod: ModuleL1 | null
): { moduleL1: ModuleL1; categoryL2: string; motherTypeL3: string; anchorKeywords: string } {
  const fullText = `${materialText || ''}\n${stem}\n${options.map((o) => o.text).join(' ')}`;

  // 1. 先检查带明确模块指示的特征规则
  for (const rule of TAXONOMY_RULES) {
    if (fileHintMod && rule.mod !== fileHintMod) continue;
    if (rule.re.test(fullText)) {
      return {
        moduleL1: rule.mod,
        categoryL2: rule.l2,
        motherTypeL3: rule.l3,
        anchorKeywords: buildAnchors(rule.mod, rule.l2, rule.l3, stem, options),
      };
    }
  }

  for (const rule of TAXONOMY_RULES) {
    if (rule.re.test(fullText)) {
      return {
        moduleL1: rule.mod,
        categoryL2: rule.l2,
        motherTypeL3: rule.l3,
        anchorKeywords: buildAnchors(rule.mod, rule.l2, rule.l3, stem, options),
      };
    }
  }

  // 2. 类比推理紧凑格式特征（如 过河拆桥：饮水思源）
  if (stem.length <= 28 && /[:：∶]/.test(stem)) {
    const mod: ModuleL1 = '判断推理';
    return {
      moduleL1: mod,
      categoryL2: '类比推理',
      motherTypeL3: '语义逻辑与语法关系',
      anchorKeywords: buildAnchors(mod, '类比推理', '语义逻辑与语法关系', stem, options),
    };
  }

  const finalMod: ModuleL1 =
    fileHintMod || (materialText ? '资料分析' : /____|横线/.test(stem) ? '言语理解' : '判断推理');
  const def = DEFAULT_TAXONOMY[finalMod];
  return {
    moduleL1: finalMod,
    categoryL2: def.l2,
    motherTypeL3: def.l3,
    anchorKeywords: buildAnchors(finalMod, def.l2, def.l3, stem, options),
  };
}

function buildAnchors(
  mod: ModuleL1,
  l2: string,
  l3: string,
  stem: string,
  options: QuestionOption[]
): string {
  const kws: string[] = [l3, l2];
  const optAndStem = `${stem} ${options.map((o) => o.text).join(' ')}`;
  const fourChars = optAndStem.match(/[\u4e00-\u9fa5]{4}/g) || [];
  for (const w of fourChars) {
    if (!STOP_FOUR_CHARS.has(w) && !kws.includes(w)) {
      kws.push(w);
      if (kws.length >= 10) break;
    }
  }
  if (mod === '政治理论') {
    for (const hw of ['新质生产力', '中国式现代化', '进一步全面深化改革', '全过程人民民主', '自我革命', '高质量发展']) {
      if (optAndStem.includes(hw) && !kws.includes(hw)) kws.push(hw);
    }
  }
  return kws.slice(0, 10).join(' ');
}

function cleanRawWorkbookLines(rawText: string): string[] {
  const rawLines = (rawText || '').replace(/\r\n/g, '\n').split('\n');
  const cleaned: string[] = [];

  for (const rawLn of rawLines) {
    const ln = rawLn.replace(/\u3000/g, ' ').replace(/[ \t]+/g, ' ').trim();
    if (!ln) continue;
    // 过滤页码行、目录点线行、常见机构水印页眉
    if (/^\d{1,4}$/.test(ln)) continue;
    if (/\.{5,}\s*\d+$/.test(ln)) continue;
    if (/微信公众号|新浪微博|内部交流讲义|用心帮助每一个认真的你|扫描二维码即可查看|扫码查看视频/.test(ln)) {
      continue;
    }
    if (/^(花生十三|粉笔公考|华图在线|腰果公考)$/.test(ln)) continue;
    cleaned.push(ln);
  }
  return cleaned;
}

function normalizeSectionKey(title: string): string {
  const m = title.match(/(20\d{2})\s*年?\s*([^\s章节套]{1,8}?[ABC甲乙丙副省地市乡镇]?)/);
  if (m) {
    return `${m[1]}${m[2]}`.replace(/\s+/g, '');
  }
  return title.replace(/\s+/g, '').slice(0, 16);
}

const SECTION_TITLE_RE =
  /^(?:(20\d{2})\s*年?\s*(?:国考|联考|省考|北京|上海|广东|江苏|浙江|山东|四川|湖北|河南|河北|福建|湖南|安徽|陕西|辽宁|重庆|广西|云南|贵州|江西|山西|吉林|黑龙江|内蒙古|新疆|海南|甘肃|宁夏|青海|天津)[A-Z甲乙丙丁卷类副省地市行政执法乡镇]*.*|(?:套题|第[一二三四五六七八九十\d]+[套组节篇讲]).{0,24})$/;

interface AnswerRecord {
  answer: string;
  analysis: string;
}

/**
 * 从文本（同册后半本、末尾答案页或独立解析 PDF）中提取全部答案与解析映射
 */
function parseAnswerAndAnalysisMap(lines: string[]): {
  bySectionAndNum: Map<string, AnswerRecord>;
  byGlobalNum: Map<number, AnswerRecord>;
} {
  const bySectionAndNum = new Map<string, AnswerRecord>();
  const byGlobalNum = new Map<number, AnswerRecord>();

  let currentSec = 'DEFAULT';
  const joinedText = lines.join('\n');

  const putAns = (sec: string, num: number, ans: string, analysis = '') => {
    const cleanAns = ans.trim().toUpperCase();
    if (!/^[A-D]$/.test(cleanAns)) return;
    const key = `${sec}::${num}`;
    const prev = bySectionAndNum.get(key);
    bySectionAndNum.set(key, {
      answer: cleanAns,
      analysis: analysis.trim() || prev?.analysis || '',
    });
    const gPrev = byGlobalNum.get(num);
    if (!gPrev || (!gPrev.analysis && analysis.trim())) {
      byGlobalNum.set(num, {
        answer: cleanAns,
        analysis: analysis.trim() || gPrev?.analysis || '',
      });
    }
  };

  // 1. 扫描紧凑答案速查表（如：2020 联考A ... 11-15. CBADC 或 1-5：ABCDA）
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (SECTION_TITLE_RE.test(ln) && ln.length <= 36) {
      currentSec = normalizeSectionKey(ln);
      continue;
    }

    // 同行 11-15. CBADC
    const inlineRangeMatches = ln.matchAll(/(\d{1,3})\s*[-~～—]\s*(\d{1,3})[\.．:：、\s]+([A-Da-d]{2,10})\b/g);
    let matchedRangeInline = false;
    for (const rm of inlineRangeMatches) {
      const s = parseInt(rm[1], 10);
      const e = parseInt(rm[2], 10);
      const letters = rm[3].toUpperCase();
      if (e >= s && e - s + 1 === letters.length) {
        matchedRangeInline = true;
        for (let k = 0; k < letters.length; k++) {
          putAns(currentSec, s + k, letters[k]);
        }
      }
    }
    if (matchedRangeInline) continue;

    // 跨行 11-15. \n CBADC（如《欣说言语刷题集》末尾页格式）
    const rangeOnly = ln.match(/^(\d{1,3})\s*[-~～—]\s*(\d{1,3})[\.．:：、]?$/);
    if (rangeOnly && i + 1 < lines.length) {
      const s = parseInt(rangeOnly[1], 10);
      const e = parseInt(rangeOnly[2], 10);
      const nextLetters = lines[i + 1].replace(/\s+/g, '').toUpperCase();
      if (/^[A-D]{2,10}$/.test(nextLetters) && e - s + 1 === nextLetters.length) {
        for (let k = 0; k < nextLetters.length; k++) {
          putAns(currentSec, s + k, nextLetters[k]);
        }
        i += 1;
        continue;
      }
    }

    // 同行多组单题答案：1.A 2.B 3.C 4.D
    const pairs = Array.from(ln.matchAll(/(?:^|\s)(\d{1,3})\s*[\.．:：、-]\s*([A-D])(?=\s|$|[，,；;])/g));
    if (pairs.length >= 3) {
      for (const pm of pairs) {
        putAns(currentSec, parseInt(pm[1], 10), pm[2]);
      }
    }
  }

  // 2. 扫描逐题详细解析块（如：59. 【答案】A \n 【解析】...）
  const detailRegex =
    /(?:^|\n)\s*(?:第\s*)?(\d{1,3})\s*(?:题|[\.．、\s])\s*(?:【?(?:参考)?答案】?|正确答案)\s*[：:为是]?\s*([A-D])\b([\s\S]*?)(?=(?:\n\s*(?:第\s*)?\d{1,3}\s*(?:题|[\.．、\s])\s*(?:【?(?:参考)?答案】?|正确答案))|$)/g;
  for (const dm of joinedText.matchAll(detailRegex)) {
    const qNum = parseInt(dm[1], 10);
    const ans = dm[2].toUpperCase();
    const rawExpl = (dm[3] || '')
      .replace(/^\s*【?解析】?\s*[：:]?\s*/, '')
      .trim()
      .slice(0, 1800);
    putAns('DEFAULT', qNum, ans, rawExpl);
  }

  return { bySectionAndNum, byGlobalNum };
}

/**
 * 从单个题目原始块中切分出题干与 A/B/C/D 四个选项
 */
function splitStemAndFourOptions(blockText: string): {
  stem: string;
  options: QuestionOption[];
  inlineAnswer?: string;
  inlineAnalysis?: string;
} | null {
  let working = blockText.trim();
  let inlineAnswer = '';
  let inlineAnalysis = '';

  const ansSplit = working.match(/(?:【?(?:参考)?答案】?|正确答案)\s*[：:为是]?\s*([A-D])\b([\s\S]*)$/);
  if (ansSplit && ansSplit.index !== undefined) {
    inlineAnswer = ansSplit[1].toUpperCase();
    inlineAnalysis = (ansSplit[2] || '')
      .replace(/^\s*[。．]?\s*【?解析】?\s*[：:]?\s*/, '')
      .trim();
    working = working.slice(0, ansSplit.index).trim();
  }

  // 匹配 A. / A． / A、 / (A) 四个选项锚点
  const optRegex = /(?:^|[\n\s])([A-D])\s*[\.．、\)]\s*/g;
  const hits: Array<{ key: string; markerStart: number; textStart: number }> = [];
  for (const m of working.matchAll(optRegex)) {
    const fullMatch = m[0];
    const key = m[1];
    const mIdx = m.index ?? 0;
    const offset = fullMatch.search(/[A-D]/);
    hits.push({
      key,
      markerStart: mIdx + offset,
      textStart: mIdx + fullMatch.length,
    });
  }

  // 兼容紧凑无空格选项（如：A.江心补漏：未雨绸缪B.不名一钱：一贫如洗C.了如指掌...D.浮光掠影...）
  let selectedHits = hits;
  const keysSeq = hits.map((h) => h.key).join('');
  if (!keysSeq.includes('ABCD')) {
    const compactRegex = /([A-D])\s*[\.．、]/g;
    const cHits: Array<{ key: string; markerStart: number; textStart: number }> = [];
    for (const m of working.matchAll(compactRegex)) {
      const mIdx = m.index ?? 0;
      cHits.push({
        key: m[1],
        markerStart: mIdx,
        textStart: mIdx + m[0].length,
      });
    }
    selectedHits = cHits;
  }

  // 从末尾向前寻找最后一组顺序正确的 A -> B -> C -> D
  let idxD = -1;
  let idxC = -1;
  let idxB = -1;
  let idxA = -1;
  for (let i = selectedHits.length - 1; i >= 0; i--) {
    const k = selectedHits[i].key;
    if (idxD === -1 && k === 'D') idxD = i;
    else if (idxD !== -1 && idxC === -1 && k === 'C') idxC = i;
    else if (idxC !== -1 && idxB === -1 && k === 'B') idxB = i;
    else if (idxB !== -1 && idxA === -1 && k === 'A') {
      idxA = i;
      break;
    }
  }

  if (idxA === -1 || idxB === -1 || idxC === -1 || idxD === -1) {
    return null;
  }

  const chosen = [selectedHits[idxA], selectedHits[idxB], selectedHits[idxC], selectedHits[idxD]];
  const stem = working.slice(0, chosen[0].markerStart).trim();
  if (stem.length < 3) return null;

  const options: QuestionOption[] = chosen.map((h, i) => {
    const endPos = i < 3 ? chosen[i + 1].markerStart : working.length;
    const optTxt = working
      .slice(h.textStart, endPos)
      .replace(/\s+/g, ' ')
      .trim();
    return { key: h.key, text: optTxt, image: null };
  });

  if (options.some((o) => !o.text)) return null;

  return {
    stem,
    options,
    inlineAnswer: inlineAnswer || undefined,
    inlineAnalysis: inlineAnalysis || undefined,
  };
}

/**
 * 核心入口：将从题本 PDF（及可选的答案解析 PDF）提取出的页面文本解析为标准真题数组
 */
export async function parsePdfIntoRealQuestions(params: {
  questionPdfName: string;
  questionExtracted: PdfBankPageExtractionOutput;
  answerExtracted?: PdfBankPageExtractionOutput | null;
  preferredModule?: ModuleL1 | '自动识别';
  enableAiFallback?: boolean;
  onProgress?: (msg: string) => void;
}): Promise<PdfQuestionParseResult> {
  const {
    questionPdfName,
    questionExtracted,
    answerExtracted,
    preferredModule = '自动识别',
    enableAiFallback = true,
    onProgress,
  } = params;

  const settings = await loadAISettings();
  const sourceLabel = questionPdfName.replace(/\.pdf$/i, '').trim();
  const fileHintMod = inferModuleFromFilename(sourceLabel, preferredModule);

  let mainRawText = questionExtracted.fullText || '';

  // 若题本是纯图片扫描版 PDF，先调用视觉模型或备用免Key OCR 将扫描页转为文本
  if (questionExtracted.isScannedPdf && questionExtracted.scannedPageImages.length > 0) {
    onProgress?.(
      `检测到扫描版题本，正在识别 ${questionExtracted.scannedPageImages.length} 页图像文字...`
    );
    mainRawText = await ocrScannedPagesBatch(questionExtracted.scannedPageImages, settings, onProgress);
  }

  let answerRawText = questionExtracted.tailPagesText || '';
  if (answerExtracted) {
    if (answerExtracted.isScannedPdf && answerExtracted.scannedPageImages.length > 0) {
      onProgress?.('正在识别配套答案 PDF 扫描页...');
      answerRawText +=
        '\n' + (await ocrScannedPagesBatch(answerExtracted.scannedPageImages, settings, onProgress));
    } else {
      answerRawText += '\n' + (answerExtracted.fullText || '');
    }
  }

  onProgress?.('正在切分题目、选项并对齐参考答案与共享材料...');
  const qLines = cleanRawWorkbookLines(mainRawText);
  const ansLines = cleanRawWorkbookLines(`${mainRawText}\n${answerRawText}`);
  const { bySectionAndNum, byGlobalNum } = parseAnswerAndAnalysisMap(ansLines);

  interface RawQuestionCandidate {
    qNum: number;
    sectionKey: string;
    sectionTitle: string;
    materialId: string | null;
    materialText: string | null;
    stem: string;
    options: QuestionOption[];
    inlineAnswer?: string;
    inlineAnalysis?: string;
  }

  const candidates: RawQuestionCandidate[] = [];
  let currentSecKey = 'DEFAULT';
  let currentSecTitle = sourceLabel;
  let activeMaterial: {
    id: string;
    text: string;
    startQ: number;
    endQ: number;
  } | null = null;

  // 第一遍扫描切分材料与单题块
  const MAT_INTRO_RE =
    /^(?:[一二三四五六七八九十]+、)?\s*(?:根据|阅读)(?:所给|以下|上述|下列)?(?:材料|资料|文字|图表|文章).*?回答\s*(\d{1,3})\s*[~～—\-至]\s*(\d{1,3})\s*题/;
  const Q_START_RE = /^(?:第\s*)?(\d{1,3})\s*[\.．、]\s*(.+)$/;
  const ANS_HEADER_LINE_RE = /^(?:第\s*)?\d{1,3}\s*(?:题|[\.．、\s])\s*(?:【?(?:参考)?答案】?|正确答案)/;

  let i = 0;
  while (i < qLines.length) {
    const ln = qLines[i];

    // 跳过明显的纯解析区开头，避免把解析里的 A项/B项 误切为新题
    if (ln === '参考答案' || ANS_HEADER_LINE_RE.test(ln)) {
      i += 1;
      continue;
    }

    if (SECTION_TITLE_RE.test(ln) && ln.length <= 36) {
      currentSecKey = normalizeSectionKey(ln);
      currentSecTitle = `${sourceLabel} · ${ln}`;
      activeMaterial = null;
      i += 1;
      continue;
    }

    const matMatch = ln.match(MAT_INTRO_RE);
    if (matMatch) {
      const sQ = parseInt(matMatch[1], 10);
      const eQ = parseInt(matMatch[2], 10);
      const matLines: string[] = [];
      i += 1;
      while (i < qLines.length) {
        const peek = qLines[i];
        const qm = peek.match(Q_START_RE);
        if (qm && parseInt(qm[1], 10) === sQ) {
          break;
        }
        if (SECTION_TITLE_RE.test(peek)) break;
        matLines.push(peek);
        i += 1;
      }
      if (matLines.length > 0) {
        const matTxt = matLines.join('\n').trim();
        activeMaterial = {
          id: `pdf_mat_${simpleHash(matTxt)}`,
          text: matTxt,
          startQ: sQ,
          endQ: eQ,
        };
      }
      continue;
    }

    const qMatch = ln.match(Q_START_RE);
    if (qMatch) {
      const qNum = parseInt(qMatch[1], 10);
      const blockLines: string[] = [qMatch[2]];
      i += 1;
      while (i < qLines.length) {
        const peek = qLines[i];
        if (
          peek === '参考答案' ||
          ANS_HEADER_LINE_RE.test(peek) ||
          SECTION_TITLE_RE.test(peek) ||
          MAT_INTRO_RE.test(peek)
        ) {
          break;
        }
        // 遇到下一道题题号且当前块已经出现过选项标记时截断
        if (Q_START_RE.test(peek) && /[A-D]\s*[\.．、\)]/.test(blockLines.join('\n'))) {
          break;
        }
        blockLines.push(peek);
        i += 1;
      }

      const split = splitStemAndFourOptions(blockLines.join('\n'));
      if (split) {
        const useMat =
          activeMaterial && qNum >= activeMaterial.startQ && qNum <= activeMaterial.endQ
            ? activeMaterial
            : null;

        candidates.push({
          qNum,
          sectionKey: currentSecKey,
          sectionTitle: currentSecTitle,
          materialId: useMat ? useMat.id : null,
          materialText: useMat ? useMat.text : null,
          stem: split.stem,
          options: split.options,
          inlineAnswer: split.inlineAnswer,
          inlineAnalysis: split.inlineAnalysis,
        });
      }
      continue;
    }

    i += 1;
  }

  // 若规则切分结果为 0（如非标讲义例题排版）且配置了 AI Key，启用 AI 结构化抽题兜底
  if (
    candidates.length === 0 &&
    enableAiFallback &&
    mainRawText.trim().length >= 50 &&
    (settings.visionModel.apiKey.trim() || settings.reasoningModel.apiKey.trim())
  ) {
    onProgress?.('常规题号未命中，正在调用 AI 智能提取非标排版题目...');
    const aiExtracted = await extractQuestionsViaAiFallback(
      mainRawText,
      answerRawText,
      sourceLabel,
      fileHintMod,
      settings
    );
    const withAns = aiExtracted.filter((q) => /^[A-D]$/.test(q.answer)).length;
    const withAna = aiExtracted.filter((q) => q.officialAnalysis.length > 5).length;
    return {
      questions: aiExtracted,
      withAnswerCount: withAns,
      withAnalysisCount: withAna,
      backfilledFromLocalBankCount: 0,
      sourceLabel,
    };
  }

  // 组装最终 RealQuestion 并对缺失答案/解析执行本地万题真题库碰撞反哺！
  const questions: RealQuestion[] = [];
  const seenHashes = new Set<string>();
  let withAnswerCount = 0;
  let withAnalysisCount = 0;
  let backfilledCount = 0;

  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx];
    const hash = simpleHash(c.stem);
    if (seenHashes.has(hash)) continue;
    seenHashes.add(hash);

    const secHit = bySectionAndNum.get(`${c.sectionKey}::${c.qNum}`);
    const globHit =
      c.sectionKey === 'DEFAULT' || bySectionAndNum.size === 0
        ? byGlobalNum.get(c.qNum)
        : undefined;

    let answer = (c.inlineAnswer || secHit?.answer || globHit?.answer || '').toUpperCase();
    let officialAnalysis = c.inlineAnalysis || secHit?.analysis || globHit?.analysis || '';
    let fastTips = '';

    const tax = classifyQuestion(c.stem, c.materialText, c.options, fileHintMod);

    // 若未附答案或仅有字母无文字解析，自动去本地 1.1 万道真题库高速碰撞补全！
    if ((!answer || !officialAnalysis) && idx < 220) {
      if (idx % 25 === 0) {
        onProgress?.(`正在与本地真题库交叉核验补全解析 (${idx + 1}/${candidates.length})...`);
      }
      const localMatch = await matchOriginalRealQuestion(c.stem, tax.moduleL1);
      if (localMatch && localMatch.similarity >= 0.72) {
        if (!answer) answer = localMatch.matched.answer;
        if (!officialAnalysis) officialAnalysis = localMatch.matched.officialAnalysis;
        fastTips = localMatch.matched.fastTips || '';
        backfilledCount += 1;
      }
    }

    const yearMatch = c.sectionTitle.match(/(20\d{2})/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : new Date().getFullYear();

    if (/^[A-D]$/.test(answer)) withAnswerCount += 1;
    if (officialAnalysis.trim().length > 4) withAnalysisCount += 1;

    questions.push({
      qid: `pdf_${hash}`,
      sourceExam: c.sectionTitle,
      year,
      province: c.sectionTitle.includes('联考') ? '联考' : '刷题集',
      moduleL1: tax.moduleL1,
      categoryL2: tax.categoryL2,
      motherTypeL3: tax.motherTypeL3,
      materialId: c.materialId,
      materialText: c.materialText,
      materialImages: [],
      stem: c.stem,
      stemImages: [],
      options: c.options,
      answer: /^[A-D]$/.test(answer) ? answer : '',
      officialAnalysis:
        officialAnalysis ||
        (answer ? `参考答案：${answer}（导入自《${sourceLabel}》第 ${c.qNum} 题）` : ''),
      fastTips,
      anchorKeywords: tax.anchorKeywords,
    });
  }

  return {
    questions,
    withAnswerCount,
    withAnalysisCount,
    backfilledFromLocalBankCount: backfilledCount,
    sourceLabel,
  };
}

async function ocrScannedPagesBatch(
  pages: Array<{ pageNum: number; base64: string }>,
  settings: Awaited<ReturnType<typeof loadAISettings>>,
  onProgress?: (msg: string) => void
): Promise<string> {
  const chunks: string[] = [];
  const batchSize = 3;
  for (let i = 0; i < pages.length; i += batchSize) {
    const slice = pages.slice(i, i + batchSize);
    onProgress?.(
      `正在识别扫描页面 (${Math.min(i + batchSize, pages.length)}/${pages.length})...`
    );
    const payloads: ImageInputPayload[] = slice.map((p) => ({
      label: '题干图',
      base64: p.base64,
      mimeType: 'image/jpeg',
    }));
    try {
      if (settings.visionModel.apiKey.trim()) {
        const txt = await callModelEndpoint(
          settings.visionModel,
          '请逐字准确还原图片中的所有公考题目、题号、ABCD选项、统计材料及答案解析，保留原有换行结构，不要遗漏任何一题。',
          '请输出完整卷面文字：',
          payloads
        );
        chunks.push(txt);
        continue;
      }
    } catch {
      // 回退备用免Key OCR
    }
    const ocrTxt = await extractTextViaFallbackOcr(payloads, {
      mode: 'force_ocr',
      localMacOcrUrl: settings.localMacOcrUrl || '',
      ocrSpaceApiKey: settings.ocrSpaceApiKey || 'helloworld',
    });
    chunks.push(ocrTxt);
  }
  return chunks.join('\n\n');
}

async function extractQuestionsViaAiFallback(
  mainText: string,
  ansText: string,
  sourceLabel: string,
  fileHintMod: ModuleL1 | null,
  settings: Awaited<ReturnType<typeof loadAISettings>>
): Promise<RealQuestion[]> {
  const endpoint =
    settings.splitVisionAndReasoning && settings.reasoningModel.apiKey.trim()
      ? settings.reasoningModel
      : settings.visionModel.apiKey.trim()
      ? settings.visionModel
      : settings.reasoningModel;

  const sys = `你是一位严谨的公考行测题库结构化专家。请从给定的 PDF 文本中提取所有完整的单项选择题，并输出 JSON 对象：
{
  "questions": [
    {
      "moduleL1": "政治理论|常识判断|言语理解|数量关系|判断推理|资料分析",
      "materialText": "若为资料分析共享材料则填入，否则为空字符串",
      "stem": "题干正文（不含题号）",
      "options": [
        {"key": "A", "text": "..."},
        {"key": "B", "text": "..."},
        {"key": "C", "text": "..."},
        {"key": "D", "text": "..."}
      ],
      "answer": "A/B/C/D（若文中未给答案请根据专业知识推算正确答案）",
      "officialAnalysis": "解析文字（若原文无解析请简明写出秒杀解析）"
    }
  ]
}`;

  const raw = await callModelEndpoint(
    endpoint,
    sys,
    `【题本内容】\n${mainText.slice(0, 22000)}\n\n${
      ansText ? `【附带参考答案内容】\n${ansText.slice(0, 8000)}` : ''
    }`
  );
  const parsed = extractFirstJsonObject(raw);
  const arr: any[] = Array.isArray(parsed.questions) ? parsed.questions : [];
  const out: RealQuestion[] = [];

  for (const item of arr) {
    const stem = String(item.stem || '').trim();
    const rawOpts: any[] = Array.isArray(item.options) ? item.options : [];
    if (!stem || rawOpts.length < 4) continue;
    const options: QuestionOption[] = rawOpts.slice(0, 4).map((o, idx) => ({
      key: String(o.key || String.fromCharCode(65 + idx)).toUpperCase(),
      text: String(o.text || '').trim(),
      image: null,
    }));
    const mat = String(item.materialText || '').trim() || null;
    const mod = fileHintMod || normalizeModuleL1(item.moduleL1);
    const tax = classifyQuestion(stem, mat, options, mod);
    const ans = String(item.answer || 'A').trim().toUpperCase().slice(0, 1);

    out.push({
      qid: `pdf_${simpleHash(stem)}`,
      sourceExam: sourceLabel,
      year: new Date().getFullYear(),
      province: '刷题集',
      moduleL1: tax.moduleL1,
      categoryL2: tax.categoryL2,
      motherTypeL3: tax.motherTypeL3,
      materialId: mat ? `pdf_mat_${simpleHash(mat)}` : null,
      materialText: mat,
      materialImages: [],
      stem,
      stemImages: [],
      options,
      answer: /^[A-D]$/.test(ans) ? ans : 'A',
      officialAnalysis: String(item.officialAnalysis || '').trim(),
      fastTips: '',
      anchorKeywords: tax.anchorKeywords,
    });
  }
  return out;
}
