import { callModelEndpoint, extractFirstJsonObject } from './aiClient';
import { selectSmartQuestionsForDrill } from '../db/database';
import {
  flattenTaxonomyText,
  KAOGONG_TAXONOMY,
  MODULES_L1,
  normalizeModuleL1,
} from '../taxonomy/kaogongTaxonomy';
import {
  ActiveDrillSession,
  AISettings,
  AppPracticeSnapshot,
  HomeCoachTurn,
  ModuleL1,
  PracticeDrillSpec,
  StudyPlanState,
} from '../types/models';

const CN_NUM_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  俩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十五: 15,
  二十: 20,
};

function parseRequestedCount(msg: string, fallback = 5): number {
  const digitMatch = msg.match(/(\d{1,2})\s*(?:道|题|个)/);
  if (digitMatch) {
    return Math.max(1, Math.min(30, parseInt(digitMatch[1], 10)));
  }
  const cnMatch = msg.match(/([一二两俩三四五六七八九十]{1,2})\s*(?:道|题|个)/);
  if (cnMatch && CN_NUM_MAP[cnMatch[1]]) {
    return CN_NUM_MAP[cnMatch[1]];
  }
  return fallback;
}

/**
 * 本地高速意图解析兜底（免 API Key 或离线时同样支持“我要练习两道图形推理”、“按计划出5道题”等自然口令！）
 */
export function parseDrillIntentLocally(
  userMessage: string,
  studyPlan: StudyPlanState | null,
  practiceSnapshot: AppPracticeSnapshot,
  lastSession?: ActiveDrillSession | null
): {
  shouldAssignQuestions: boolean;
  title: string;
  reply: string;
  specs: PracticeDrillSpec[];
} {
  const msg = userMessage.trim();
  const count = parseRequestedCount(msg, 5);

  // 1. “换一批 / 再来几道”延续上一次规格
  if (/换一[批组]|再来|继续练|再出/.test(msg) && lastSession?.specs?.length) {
    const nextSpecs = lastSession.specs.map((s) => ({
      ...s,
      count: /\d|[一二两三四五六七八九十]/.test(msg) ? count : s.count,
    }));
    const totalReq = nextSpecs.reduce((acc, s) => acc + s.count, 0);
    return {
      shouldAssignQuestions: true,
      title: lastSession.title.replace(/\(\d+题\)/, `(${totalReq}题)`),
      reply: `没问题！已按相同考点方向为你从题库重新抽取了 ${totalReq} 道未刷过的新题，已同步更新到刷题页。`,
      specs: nextSpecs,
    };
  }

  // 2. 精确检测高频二级/三级题型关键词（如“图形推理”、“逻辑填空”、“两期比重”等）
  const QUICK_TOPIC_MAP: Array<{
    re: RegExp;
    label: string;
    mod: ModuleL1;
    l2?: string;
    l3?: string;
  }> = [
    { re: /一笔画|奇点/, label: '图推一笔画', mod: '判断推理', l2: '图形推理', l3: '数量类-笔画数(奇点数)' },
    { re: /对称/, label: '图推对称性', mod: '判断推理', l2: '图形推理', l3: '属性类-对称性细化(轴方向/轴数量/过点线面)' },
    { re: /黑白|平移|旋转|样式/, label: '图推位置样式', mod: '判断推理', l2: '图形推理', l3: '位置与样式类(平移旋转/黑白运算/求同存异)' },
    { re: /六面体|折纸|空间重构/, label: '空间重构', mod: '判断推理', l2: '图形推理', l3: '空间重构(六面体/立体拼合)' },
    { re: /截面|三视图|视图/, label: '截面与视图', mod: '判断推理', l2: '图形推理', l3: '立体视图与截面图' },
    { re: /图形推理|图推/, label: '图形推理', mod: '判断推理', l2: '图形推理' },
    { re: /类比/, label: '类比推理', mod: '判断推理', l2: '类比推理' },
    { re: /定义判断|定义题/, label: '定义判断', mod: '判断推理', l2: '定义判断' },
    { re: /削弱/, label: '削弱论证', mod: '判断推理', l2: '逻辑判断', l3: '削弱论证(拆桥/因果倒置/他因)' },
    { re: /加强|搭桥|前提/, label: '加强与搭桥', mod: '判断推理', l2: '逻辑判断', l3: '加强论证-搭桥与必要前提' },
    { re: /逻辑判断|逻辑题/, label: '逻辑判断', mod: '判断推理', l2: '逻辑判断' },
    { re: /逻辑填空|选词|成语/, label: '逻辑填空成语辨析', mod: '言语理解', l2: '逻辑填空', l3: '实词与高频成语语境辨析' },
    { re: /中心理解|主旨|片段阅读/, label: '中心理解题', mod: '言语理解', l2: '片段阅读', l3: '中心理解题(转折/因果/必要条件)' },
    { re: /语句排序|排序题/, label: '语句排序', mod: '言语理解', l2: '语句表达', l3: '语句排序(首尾句/指代捆绑)' },
    { re: /两期比重/, label: '两期比重差', mod: '资料分析', l2: '比重问题', l3: '两期比重差' },
    { re: /盐水|混合增长/, label: '混合增长率(盐水法)', mod: '资料分析', l2: '增长率', l3: '混合增长率(盐水法)' },
    { re: /增长量|百化分|415/, label: '现期增长量', mod: '资料分析', l2: '增长量', l3: '现期增长量计算(415/百化分)' },
    { re: /基期/, label: '基期量计算', mod: '资料分析', l2: '基期与现期', l3: '基期量计算(截位/假设分配)' },
    { re: /工程问题/, label: '工程问题', mod: '数量关系', l2: '数学运算', l3: '工程问题(特值赋值法)' },
    { re: /行程问题/, label: '行程问题', mod: '数量关系', l2: '数学运算', l3: '行程问题(相遇追及/流水行船)' },
    { re: /经济利润/, label: '经济利润问题', mod: '数量关系', l2: '数学运算', l3: '经济利润问题' },
    { re: /新质生产力/, label: '新质生产力', mod: '政治理论', l2: '创新理论与经济', l3: '新质生产力与高质量发展' },
  ];

  for (const item of QUICK_TOPIC_MAP) {
    if (item.re.test(msg)) {
      // 若用户指定了“图形推理”且当前学习计划里有正在推进的图推细分母题，自动贴合计划章节母题！
      let planAlignedL3 = item.l3;
      let planHint = '';
      if (!planAlignedL3 && studyPlan?.chapters?.length) {
        const activeCh = studyPlan.chapters.find(
          (c) =>
            c.moduleL1 === item.mod &&
            c.progressPercent < 100 &&
            c.relatedMotherTypes.length > 0
        );
        if (activeCh) {
          const validL3s = item.l2
            ? KAOGONG_TAXONOMY[item.mod][item.l2] || []
            : Object.values(KAOGONG_TAXONOMY[item.mod]).flat();
          const matched = activeCh.relatedMotherTypes.find((mt) =>
            validL3s.includes(mt)
          );
          if (matched) {
            planAlignedL3 = matched;
            planHint = `（贴合你当前计划章节《${activeCh.title}》重点考点「${matched}」）`;
          }
        }
      }

      return {
        shouldAssignQuestions: true,
        title: `AI定制：${item.label}专项 (${count}题)`,
        reply: `收到！已结合你的练习诉求${planHint}，从本地真题库中精选了 ${count} 道「${item.label}」真题，并已同步更新到刷题页面，点击下方按钮即可直接开刷！`,
        specs: [
          {
            moduleL1: item.mod,
            categoryL2: item.l2,
            motherTypeL3: planAlignedL3,
            count,
          },
        ],
      };
    }
  }

  // 3. 检测一级大模块名
  for (const mod of MODULES_L1) {
    if (msg.includes(mod) || msg.includes(mod.slice(0, 2))) {
      return {
        shouldAssignQuestions: true,
        title: `AI定制：${mod}特训 (${count}题)`,
        reply: `好的！已为你从真题库挑出 ${count} 道「${mod}」高频代表真题（优先未刷过的新题），已更新到刷题页！`,
        specs: [{ moduleL1: mod, count }],
      };
    }
  }

  // 4. “按当前计划出题 / 今日任务配套练”
  if (/计划|今日|今天|进度|讲义|出题|练习|刷题|来.*题|抽.*题|薄弱/.test(msg)) {
    if (studyPlan?.chapters?.length) {
      const currentChapter =
        studyPlan.chapters.find((c) => c.progressPercent < 100) ||
        studyPlan.chapters[0];
      const targetL3 = currentChapter.relatedMotherTypes[0];
      return {
        shouldAssignQuestions: true,
        title: `计划配套：${currentChapter.title} (${count}题)`,
        reply: `根据你当前的讲义规划进度（正在推进《${currentChapter.title}》），我为你从题库匹配了 ${count} 道同考点历年真题，已经更新到刷题页面啦！`,
        specs: [
          {
            moduleL1: currentChapter.moduleL1,
            motherTypeL3: targetL3,
            count,
          },
        ],
      };
    }

    if (practiceSnapshot.weakMotherTypes.length > 0) {
      const firstWeak = practiceSnapshot.weakMotherTypes[0];
      const mod = normalizeModuleL1(firstWeak.split('-')[0]);
      return {
        shouldAssignQuestions: true,
        title: `薄弱母题强化练 (${count}题)`,
        reply: `结合你的错题本记录（近期高频薄弱项：${firstWeak}），已为你定制抽取了 ${count} 道针对性真题并同步到刷题页！`,
        specs: [{ moduleL1: mod, count }],
      };
    }

    return {
      shouldAssignQuestions: true,
      title: `行测高频母题小练 (${count}题)`,
      reply: `已为你从本地万题真题库抽取了 ${count} 道高频核心母题并更新到刷题页，随时开刷！`,
      specs: [{ moduleL1: '判断推理', categoryL2: '图形推理', count: Math.ceil(count / 2) }, { moduleL1: '资料分析', count: Math.floor(count / 2) || 1 }],
    };
  }

  return {
    shouldAssignQuestions: false,
    title: '',
    reply:
      '你可以直接告诉我你想练什么、练几道题（例如：“我要练习两道图形推理”、“按今天计划给我出5道题”或“来3道资料分析两期比重”），我会立即从题库为你抽题并同步到刷题页面！',
    specs: [],
  };
}

/**
 * 首页 AI 伴学对话与智能按计划抽题主入口
 */
export async function chatWithHomePracticeCoach(params: {
  userMessage: string;
  studyPlan: StudyPlanState | null;
  practiceSnapshot: AppPracticeSnapshot;
  chatHistory: HomeCoachTurn[];
  lastSession: ActiveDrillSession | null;
  settings: AISettings;
}): Promise<{
  reply: string;
  newSession: ActiveDrillSession | null;
}> {
  const {
    userMessage,
    studyPlan,
    practiceSnapshot,
    chatHistory,
    lastSession,
    settings,
  } = params;

  const recentExcludedQids = lastSession?.questions.map((q) => q.qid) || [];

  const endpoint =
    settings.splitVisionAndReasoning && settings.reasoningModel.apiKey.trim()
      ? settings.reasoningModel
      : settings.visionModel.apiKey.trim()
      ? settings.visionModel
      : settings.reasoningModel;

  // 若已配置大模型 API Key，优先让大模型结合当前学习计划与上下文做精准调度与自然对话
  if (endpoint.apiKey.trim()) {
    try {
      const planSummary = studyPlan
        ? [
            `【当前学习计划】${studyPlan.planTitle}（总进度 ${studyPlan.overallProgressPercent}%）`,
            `【当前阶段诊断】${studyPlan.currentStageDiagnosis}`,
            `【今日待完成计划任务】${
              studyPlan.dailyTasks
                .filter((t) => !t.completed)
                .map((t) => `${t.title}(${t.targetMinutes}分钟)`)
                .join('；') || '今日任务已全部打卡'
            }`,
            `【正在推进的讲义章节】${studyPlan.chapters
              .filter((c) => c.progressPercent < 100)
              .slice(0, 4)
              .map(
                (c) =>
                  `${c.title}[模块:${c.moduleL1} | 关联母题:${c.relatedMotherTypes.join('/')}]`
              )
              .join('；')}`,
          ].join('\n')
        : '【当前学习计划】暂未上传讲义计划（可结合考生诉求与错题薄弱项抽题）';

      const sysPrompt = `你是「公考朱批录」主页内置的 AI 随堂出题教练。你能直接读取考生的【当前讲义学习计划】、【错题薄弱统计】，并直接控制本地 1.1 万+ 道真题库为考生抽题更新到「刷题页面」！

核心规则：
1. 当考生表达想要做题/刷题/练习（例如“我要练习两道图形推理”、“按今天计划给我出5道题”、“来3道言语逻辑填空”、“换一批”），必须将 "shouldAssignQuestions" 设为 true，并严格遵守考生指定的题目数量（如“两道”则 count=2）！
2. 如果考生只说了大类（如“练习两道图形推理”），而【当前学习计划】中恰好有正在推进的该模块细分考点，优先参考计划进度选择贴合的题型，并在 reply 中自然点明；若考生明确指定了具体题型/模块，严格按考生要求执行！
3. 如果考生只是闲聊、咨询备考策略或询问计划，不需要立即抽题，则将 "shouldAssignQuestions" 设为 false，正常贴心解答即可。

【标准题库三级分类树（specs 中的 moduleL1 / categoryL2 / motherTypeL3 请尽量从此处精确选取，若选整个二级大类如“图形推理”，motherTypeL3 填空字符串 "" 即可）】
${flattenTaxonomyText()}

请严格且仅输出如下 JSON 对象：
{
  "reply": "给考生的精炼自然回复（80字以内，说明结合计划/诉求为他安排了什么题，提醒已同步到刷题页）",
  "shouldAssignQuestions": true,
  "sessionTitle": "定制题单标题（如：图形推理专项练 2题）",
  "specs": [
    {
      "moduleL1": "政治理论|常识判断|言语理解|数量关系|判断推理|资料分析 之一",
      "categoryL2": "二级题型名（如 图形推理 / 逻辑填空 / 比重问题，不限则填空字符串）",
      "motherTypeL3": "三级母题名（若用户要练整个二级题型如‘图形推理’，此处留空字符串即可，除非计划或用户指定了细分考点）",
      "keyword": "可选检索关键词（如具体成语名，常规题型留空字符串）",
      "count": 2
    }
  ]
}`;

      const historyTurns = chatHistory.slice(-6).map((h) => ({
        role: h.role,
        content: h.content,
        timestamp: h.timestamp,
      }));

      const userCtx = [
        planSummary,
        `【错题薄弱母题】${practiceSnapshot.weakMotherTypes.join('、') || '暂无'}`,
        lastSession
          ? `【上一轮刚布置的题单】${lastSession.title}（共 ${lastSession.questions.length} 题）`
          : '',
        `【考生最新输入】${userMessage}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const raw = await callModelEndpoint(endpoint, sysPrompt, userCtx, [], historyTurns);
      const parsed = extractFirstJsonObject(raw);

      if (!parsed.shouldAssignQuestions) {
        return {
          reply: String(parsed.reply || '随时告诉我你想练习的模块和题量！').trim(),
          newSession: null,
        };
      }

      const rawSpecs: any[] = Array.isArray(parsed.specs) ? parsed.specs : [];
      const cleanSpecs: PracticeDrillSpec[] = rawSpecs
        .map((s) => {
          const mod = s.moduleL1 ? normalizeModuleL1(String(s.moduleL1)) : undefined;
          const stdL2s = mod ? Object.keys(KAOGONG_TAXONOMY[mod]) : [];
          const rawL2 = String(s.categoryL2 || '').trim();
          const matchedL2 = rawL2
            ? stdL2s.find((x) => x === rawL2 || x.includes(rawL2) || rawL2.includes(x))
            : undefined;

          const stdL3s = mod
            ? matchedL2
              ? KAOGONG_TAXONOMY[mod][matchedL2]
              : Object.values(KAOGONG_TAXONOMY[mod]).flat()
            : [];
          const rawL3 = String(s.motherTypeL3 || '').trim();
          const matchedL3 = rawL3
            ? stdL3s.find(
                (x) =>
                  x === rawL3 ||
                  x.includes(rawL3) ||
                  rawL3.includes(x.split('(')[0])
              )
            : undefined;

          return {
            moduleL1: mod,
            categoryL2: matchedL2,
            motherTypeL3: matchedL3,
            keyword: String(s.keyword || '').trim() || undefined,
            count: Math.max(1, Math.min(25, Number(s.count || 3))),
          };
        })
        .filter((s) => s.count > 0);

      if (cleanSpecs.length > 0) {
        const questions = await selectSmartQuestionsForDrill(
          cleanSpecs,
          recentExcludedQids
        );
        if (questions.length > 0) {
          const now = Date.now();
          const title =
            String(parsed.sessionTitle || '').trim() ||
            `AI 定制特训 (${questions.length}题)`;
          const reply =
            String(parsed.reply || '').trim() ||
            `已结合当前计划为你从题库调出 ${questions.length} 道题，并同步更新到刷题页！`;
          return {
            reply,
            newSession: {
              id: `drill_${now}`,
              title,
              coachNote: reply,
              specs: cleanSpecs,
              questions,
              completedMap: {},
              createdAt: now,
            },
          };
        }
      }
    } catch {
      // 网络波动或 JSON 解析失败时平滑降级至本地秒级语义抽题引擎
    }
  }

  // 本地免 Key / 离线兜底抽题引擎
  const localIntent = parseDrillIntentLocally(
    userMessage,
    studyPlan,
    practiceSnapshot,
    lastSession
  );
  if (!localIntent.shouldAssignQuestions || localIntent.specs.length === 0) {
    return {
      reply: localIntent.reply,
      newSession: null,
    };
  }

  const questions = await selectSmartQuestionsForDrill(
    localIntent.specs,
    recentExcludedQids
  );
  const now = Date.now();
  return {
    reply: localIntent.reply,
    newSession: {
      id: `drill_${now}`,
      title: `${localIntent.title.replace(/\(\d+题\)/, '')} (${questions.length}题)`.trim(),
      coachNote: localIntent.reply,
      specs: localIntent.specs,
      questions,
      completedMap: {},
      createdAt: now,
    },
  };
}
