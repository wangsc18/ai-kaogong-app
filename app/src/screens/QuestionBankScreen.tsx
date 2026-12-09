import React, { useCallback, useEffect, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { PdfQuestionImportModal } from '../components/PdfQuestionImportModal';
import { QuestionView } from '../components/QuestionView';
import { ModuleBadge } from '../components/TagBadge';
import {
  addRealQuestionToMistakes,
  getSavedMistakesByMatchedQids,
  queryRealQuestions,
  recordPracticeAttempt,
  saveActiveDrillSession,
  selectSmartQuestionsForDrill,
  upsertMistake,
} from '../db/database';
import { KAOGONG_TAXONOMY, MODULES_L1 } from '../taxonomy/kaogongTaxonomy';
import {
  ActiveDrillSession,
  ChatTurn,
  MistakeRecord,
  ModuleL1,
  RealQuestion,
} from '../types/models';

interface Props {
  refreshTick: number;
  totalCount: number;
  activePackName: string;
  activeDrillSession?: ActiveDrillSession | null;
  drillFocusSeq?: number;
  onUpdateDrillSession?: (next: ActiveDrillSession | null) => void;
  onOpenMistake?: (mistake: MistakeRecord) => void;
  presetFilter?: {
    moduleL1: ModuleL1;
    motherTypeL3?: string;
    seq: number;
  } | null;
  onDataChanged?: () => void;
}

export function QuestionBankScreen({
  refreshTick,
  totalCount,
  activePackName,
  activeDrillSession,
  drillFocusSeq,
  onUpdateDrillSession,
  onOpenMistake,
  presetFilter,
  onDataChanged,
}: Props) {
  const [viewMode, setViewMode] = useState<'ai_drill' | 'all_bank'>(
    activeDrillSession?.questions?.length ? 'ai_drill' : 'all_bank'
  );
  const [moduleFilter, setModuleFilter] = useState<ModuleL1 | '全部'>('全部');
  const [motherFilter, setMotherFilter] = useState<string>('');
  const [keyword, setKeyword] = useState<string>('');
  const [questions, setQuestions] = useState<RealQuestion[]>([]);
  const [expandedQid, setExpandedQid] = useState<string | null>(null);
  const [pdfImportVisible, setPdfImportVisible] = useState(false);
  const [savedMistakeMap, setSavedMistakeMap] = useState<Record<string, MistakeRecord>>({});
  const [chatMapByQid, setChatMapByQid] = useState<Record<string, ChatTurn[]>>({});
  const [bankAttemptMap, setBankAttemptMap] = useState<Record<string, string>>({});

  // 当首页 AI 生成新题单或点击“去刷题”时，自动切换到「AI 定制刷题单」并展开第一道未做题！
  useEffect(() => {
    if (activeDrillSession && activeDrillSession.questions.length > 0) {
      setViewMode('ai_drill');
      const firstUndone =
        activeDrillSession.questions.find(
          (q) => !activeDrillSession.completedMap?.[q.qid]
        ) || activeDrillSession.questions[0];
      setExpandedQid(firstUndone?.qid || null);
    }
  }, [activeDrillSession?.id, drillFocusSeq]);

  // 当从讲义章节点击“刷本章真题”跳转过来时，切到全库检索模式
  useEffect(() => {
    if (!presetFilter) return;
    setViewMode('all_bank');
    setModuleFilter(presetFilter.moduleL1);
    const allMothers = Object.values(KAOGONG_TAXONOMY[presetFilter.moduleL1]).flat();
    const rawTarget = (presetFilter.motherTypeL3 || '').trim();
    const matchedL3 = rawTarget
      ? allMothers.find(
          (std) =>
            std === rawTarget ||
            std.includes(rawTarget) ||
            rawTarget.includes(std.split('(')[0])
        ) || ''
      : '';
    setMotherFilter(matchedL3);
    setKeyword(matchedL3 ? '' : rawTarget);
  }, [presetFilter]);

  const loadQuestions = useCallback(async () => {
    const list = await queryRealQuestions({
      moduleL1: moduleFilter,
      motherTypeL3: motherFilter || undefined,
      keyword: keyword || undefined,
      limit: 60,
    });
    setQuestions(list);
  }, [moduleFilter, motherFilter, keyword]);

  useEffect(() => {
    loadQuestions();
  }, [loadQuestions, refreshTick]);

  // 同步当前展示题目的错题本收录状态（用于在刷题页显示“已收入错题本”与同步答疑对话）
  const refreshSavedMistakeMap = useCallback(async () => {
    const qids = Array.from(
      new Set([
        ...(activeDrillSession?.questions.map((q) => q.qid) || []),
        ...questions.map((q) => q.qid),
      ])
    );
    if (!qids.length) return;
    const map = await getSavedMistakesByMatchedQids(qids);
    setSavedMistakeMap(map);
  }, [activeDrillSession?.questions, questions]);

  useEffect(() => {
    refreshSavedMistakeMap();
  }, [refreshSavedMistakeMap, refreshTick]);

  const handleAddQuestionToMistakes = async (
    q: RealQuestion,
    wrongAnswer: string,
    timeSpentSec: number,
    chatHistory: ChatTurn[]
  ) => {
    const { record } = await addRealQuestionToMistakes({
      question: q,
      myWrongAnswer: wrongAnswer,
      timeSpentSec,
      chatHistory,
    });
    setSavedMistakeMap((prev) => ({ ...prev, [q.qid]: record }));
    if (chatHistory.length > 0) {
      setChatMapByQid((prev) => ({ ...prev, [q.qid]: chatHistory }));
    }
    onDataChanged?.();
  };

  const handleInlineChatChange = async (q: RealQuestion, nextHistory: ChatTurn[]) => {
    setChatMapByQid((prev) => ({ ...prev, [q.qid]: nextHistory }));
    const existingSaved = savedMistakeMap[q.qid];
    if (existingSaved) {
      const updated: MistakeRecord = {
        ...existingSaved,
        chatHistory: nextHistory,
        updatedAt: Date.now(),
      };
      await upsertMistake(updated);
      setSavedMistakeMap((prev) => ({ ...prev, [q.qid]: updated }));
      onDataChanged?.();
    }
  };

  const handleDrillQuestionAttempt = async (
    q: RealQuestion,
    res: { selectedAnswer: string; isCorrect: boolean; timeSpentSec: number }
  ) => {
    await recordPracticeAttempt({
      id: `pl_drill_${Date.now()}`,
      targetType: 'real_question',
      targetId: q.qid,
      selectedAnswer: res.selectedAnswer,
      isCorrect: res.isCorrect,
      timeSpentSec: res.timeSpentSec,
      createdAt: Date.now(),
    });

    if (activeDrillSession) {
      const nextSession: ActiveDrillSession = {
        ...activeDrillSession,
        completedMap: {
          ...(activeDrillSession.completedMap || {}),
          [q.qid]: res,
        },
      };
      await saveActiveDrillSession(nextSession);
      onUpdateDrillSession?.(nextSession);
    }
  };

  const handleRefreshSameSpecDrill = async () => {
    if (!activeDrillSession?.specs?.length) return;
    const prevQids = activeDrillSession.questions.map((q) => q.qid);
    const nextQs = await selectSmartQuestionsForDrill(
      activeDrillSession.specs,
      prevQids
    );
    if (!nextQs.length) return;
    const now = Date.now();
    const nextSession: ActiveDrillSession = {
      ...activeDrillSession,
      id: `drill_${now}`,
      questions: nextQs,
      completedMap: {},
      createdAt: now,
    };
    await saveActiveDrillSession(nextSession);
    onUpdateDrillSession?.(nextSession);
    setExpandedQid(nextQs[0].qid);
  };

  const availableMothers =
    moduleFilter === '全部'
      ? []
      : Object.values(KAOGONG_TAXONOMY[moduleFilter]).flat();

  const hasDrill = Boolean(activeDrillSession && activeDrillSession.questions.length > 0);
  const drillDoneCount = activeDrillSession
    ? Object.keys(activeDrillSession.completedMap || {}).length
    : 0;
  const drillCorrectCount = activeDrillSession
    ? Object.values(activeDrillSession.completedMap || {}).filter((v) => v.isCorrect)
        .length
    : 0;

  return (
    <View style={styles.container}>
      {/* 顶部题库状态栏与模式切换 */}
      <View style={styles.headerBox}>
        <View style={styles.packStatusRow}>
          <Text style={styles.packTitle} numberOfLines={1}>
            📦 {activePackName}（{totalCount}题）
          </Text>
          <Pressable
            style={styles.importPdfBtn}
            onPress={() => setPdfImportVisible(true)}
          >
            <Ionicons name="document-attach-outline" size={14} color="#FFFFFF" />
            <Text style={styles.importPdfBtnText}>+ 导入PDF题库</Text>
          </Pressable>
        </View>

        {hasDrill ? (
          <View style={styles.modeSegRow}>
            <Pressable
              style={[
                styles.modeSegBtn,
                viewMode === 'ai_drill' && styles.modeSegBtnActive,
              ]}
              onPress={() => setViewMode('ai_drill')}
            >
              <Text
                style={[
                  styles.modeSegText,
                  viewMode === 'ai_drill' && styles.modeSegTextActive,
                ]}
              >
                🎯 AI 定制刷题单 ({drillDoneCount}/{activeDrillSession!.questions.length})
              </Text>
            </Pressable>

            <Pressable
              style={[
                styles.modeSegBtn,
                viewMode === 'all_bank' && styles.modeSegBtnActive,
              ]}
              onPress={() => setViewMode('all_bank')}
            >
              <Text
                style={[
                  styles.modeSegText,
                  viewMode === 'all_bank' && styles.modeSegTextActive,
                ]}
              >
                📚 全库自由检索
              </Text>
            </Pressable>
          </View>
        ) : null}

        {(!hasDrill || viewMode === 'all_bank') && (
          <>
            <View style={styles.searchBox}>
              <Ionicons name="search" size={16} color="#9CA3AF" />
              <TextInput
                style={styles.searchInput}
                placeholder="全文秒搜：如 相得益彰 / 两期比重差 / 新质生产力"
                value={keyword}
                onChangeText={setKeyword}
              />
              {keyword ? (
                <Pressable onPress={() => setKeyword('')}>
                  <Ionicons name="close-circle" size={16} color="#9CA3AF" />
                </Pressable>
              ) : null}
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              {(['全部', ...MODULES_L1] as const).map((m) => {
                const active = moduleFilter === m;
                return (
                  <Pressable
                    key={m}
                    style={[styles.chip, active && styles.chipActive]}
                    onPress={() => {
                      setModuleFilter(m);
                      setMotherFilter('');
                    }}
                  >
                    <Text style={[styles.chipText, active && styles.chipTextActive]}>
                      {m}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            {availableMothers.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.chipRow}
              >
                <Pressable
                  style={[styles.subChip, !motherFilter && styles.subChipActive]}
                  onPress={() => setMotherFilter('')}
                >
                  <Text
                    style={[
                      styles.subChipText,
                      !motherFilter && styles.subChipTextActive,
                    ]}
                  >
                    全部母题
                  </Text>
                </Pressable>
                {availableMothers.map((l3) => {
                  const active = motherFilter === l3;
                  return (
                    <Pressable
                      key={l3}
                      style={[styles.subChip, active && styles.subChipActive]}
                      onPress={() => setMotherFilter(l3)}
                    >
                      <Text
                        style={[styles.subChipText, active && styles.subChipTextActive]}
                      >
                        {l3}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            ) : null}
          </>
        )}
      </View>

      {/* 内容区：AI 定制刷题单模式 vs 全库自由检索模式 */}
      {hasDrill && viewMode === 'ai_drill' ? (
        <ScrollView contentContainerStyle={styles.listBody}>
          <View style={styles.drillBannerCard}>
            <View style={styles.drillBannerTop}>
              <View style={{ flex: 1 }}>
                <Text style={styles.drillBannerTitle}>
                  🤖 {activeDrillSession!.title}
                </Text>
                <Text style={styles.drillBannerNote}>
                  {activeDrillSession!.coachNote}
                </Text>
              </View>
            </View>

            <View style={styles.drillStatsRow}>
              <Text style={styles.drillStatsText}>
                进度：{drillDoneCount} / {activeDrillSession!.questions.length} 题 · 答对{' '}
                {drillCorrectCount} 题
              </Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  style={styles.drillMiniBtn}
                  onPress={handleRefreshSameSpecDrill}
                >
                  <Ionicons name="refresh" size={13} color="#E0E7FF" />
                  <Text style={styles.drillMiniBtnText}>再换一组</Text>
                </Pressable>
                <Pressable
                  style={[styles.drillMiniBtn, { backgroundColor: 'rgba(255,255,255,0.12)' }]}
                  onPress={async () => {
                    await saveActiveDrillSession(null);
                    onUpdateDrillSession?.(null);
                    setViewMode('all_bank');
                  }}
                >
                  <Text style={styles.drillMiniBtnText}>结束题单</Text>
                </Pressable>
              </View>
            </View>
          </View>

          {activeDrillSession!.questions.map((q, idx) => {
            const isOpen = expandedQid === q.qid;
            const doneInfo = activeDrillSession!.completedMap?.[q.qid];
            const nextQ = activeDrillSession!.questions[idx + 1];

            return (
              <View key={q.qid} style={styles.qCard}>
                <Pressable
                  style={styles.qCardHeader}
                  onPress={() => setExpandedQid(isOpen ? null : q.qid)}
                >
                  <View style={{ flex: 1, gap: 5 }}>
                    <View style={styles.qMetaRow}>
                      <Text style={styles.seqPill}>第 {idx + 1} 题</Text>
                      <ModuleBadge module={q.moduleL1} />
                      <Text style={styles.motherText} numberOfLines={1}>
                        {q.motherTypeL3}
                      </Text>
                      {doneInfo ? (
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '800',
                            color: doneInfo.isCorrect ? '#059669' : '#DC2626',
                          }}
                        >
                          {doneInfo.isCorrect ? '✓ 答对' : `✗ 错选${doneInfo.selectedAnswer}`}
                        </Text>
                      ) : (
                        <Text style={styles.yearText}>待作答</Text>
                      )}
                    </View>
                    {!isOpen ? (
                      <Text style={styles.stemPreview} numberOfLines={2}>
                        {q.stem}
                      </Text>
                    ) : null}
                  </View>
                  <Ionicons
                    name={isOpen ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color="#6B7280"
                  />
                </Pressable>

                {isOpen ? (
                  <View style={styles.expandedWrap}>
                    <QuestionView
                      sourceBadge={q.sourceExam}
                      moduleL1={q.moduleL1}
                      categoryL2={q.categoryL2}
                      motherTypeL3={q.motherTypeL3}
                      materialText={q.materialText}
                      materialImages={q.materialImages}
                      stemText={q.stem}
                      stemImages={q.stemImages}
                      options={q.options}
                      correctAnswer={q.answer}
                      initialSelectedAnswer={doneInfo?.selectedAnswer || null}
                      fastTips={q.fastTips}
                      analysisText={q.officialAnalysis}
                      defaultRevealAnswer={false}
                      onAttemptComplete={(res) => handleDrillQuestionAttempt(q, res)}
                      isSavedToMistakes={Boolean(savedMistakeMap[q.qid])}
                      onAddToMistakes={(wrongAns, spentSec, chatHist) =>
                        handleAddQuestionToMistakes(q, wrongAns, spentSec, chatHist)
                      }
                      onOpenSavedMistake={
                        savedMistakeMap[q.qid] && onOpenMistake
                          ? () => onOpenMistake(savedMistakeMap[q.qid])
                          : undefined
                      }
                      enableInlineTutor
                      initialChatHistory={
                        chatMapByQid[q.qid] || savedMistakeMap[q.qid]?.chatHistory || []
                      }
                      onInlineChatChange={(nextHist) => handleInlineChatChange(q, nextHist)}
                    />
                    {doneInfo && nextQ ? (
                      <Pressable
                        style={styles.nextQuestionBtn}
                        onPress={() => setExpandedQid(nextQ.qid)}
                      >
                        <Text style={styles.nextQuestionBtnText}>
                          继续做第 {idx + 2} 题 →
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      ) : (
        /* 全库自由检索列表 */
        <ScrollView contentContainerStyle={styles.listBody}>
          {questions.map((q) => {
            const isOpen = expandedQid === q.qid;
            return (
              <View key={q.qid} style={styles.qCard}>
                <Pressable
                  style={styles.qCardHeader}
                  onPress={() => setExpandedQid(isOpen ? null : q.qid)}
                >
                  <View style={{ flex: 1, gap: 5 }}>
                    <View style={styles.qMetaRow}>
                      <ModuleBadge module={q.moduleL1} />
                      <Text style={styles.motherText} numberOfLines={1}>
                        {q.motherTypeL3}
                      </Text>
                      <Text style={styles.yearText}>
                        {q.year}·{q.province}
                      </Text>
                    </View>
                    {!isOpen ? (
                      <Text style={styles.stemPreview} numberOfLines={2}>
                        {q.stem}
                      </Text>
                    ) : null}
                  </View>
                  <Ionicons
                    name={isOpen ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color="#6B7280"
                  />
                </Pressable>

                {isOpen ? (
                  <View style={styles.expandedWrap}>
                    <QuestionView
                      sourceBadge={q.sourceExam}
                      moduleL1={q.moduleL1}
                      categoryL2={q.categoryL2}
                      motherTypeL3={q.motherTypeL3}
                      materialText={q.materialText}
                      materialImages={q.materialImages}
                      stemText={q.stem}
                      stemImages={q.stemImages}
                      options={q.options}
                      correctAnswer={q.answer}
                      initialSelectedAnswer={bankAttemptMap[q.qid] || null}
                      fastTips={q.fastTips}
                      analysisText={q.officialAnalysis}
                      defaultRevealAnswer={false}
                      onAttemptComplete={async (res) => {
                        setBankAttemptMap((prev) => ({
                          ...prev,
                          [q.qid]: res.selectedAnswer,
                        }));
                        await recordPracticeAttempt({
                          id: `pl_bank_${Date.now()}`,
                          targetType: 'real_question',
                          targetId: q.qid,
                          selectedAnswer: res.selectedAnswer,
                          isCorrect: res.isCorrect,
                          timeSpentSec: res.timeSpentSec,
                          createdAt: Date.now(),
                        });
                      }}
                      isSavedToMistakes={Boolean(savedMistakeMap[q.qid])}
                      onAddToMistakes={(wrongAns, spentSec, chatHist) =>
                        handleAddQuestionToMistakes(q, wrongAns, spentSec, chatHist)
                      }
                      onOpenSavedMistake={
                        savedMistakeMap[q.qid] && onOpenMistake
                          ? () => onOpenMistake(savedMistakeMap[q.qid])
                          : undefined
                      }
                      enableInlineTutor
                      initialChatHistory={
                        chatMapByQid[q.qid] || savedMistakeMap[q.qid]?.chatHistory || []
                      }
                      onInlineChatChange={(nextHist) => handleInlineChatChange(q, nextHist)}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      )}

      <PdfQuestionImportModal
        visible={pdfImportVisible}
        onClose={() => setPdfImportVisible(false)}
        onImported={() => {
          loadQuestions();
          onDataChanged?.();
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F3F4F6',
  },
  headerBox: {
    backgroundColor: '#FFFFFF',
    paddingTop: 10,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#E5E7EB',
    gap: 8,
  },
  packStatusRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 14,
  },
  packTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#374151',
    flex: 1,
  },
  importPdfBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#4F46E5',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  importPdfBtnText: {
    fontSize: 11.8,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  modeSegRow: {
    flexDirection: 'row',
    backgroundColor: '#F3F4F6',
    marginHorizontal: 14,
    borderRadius: 10,
    padding: 3,
  },
  modeSegBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    alignItems: 'center',
  },
  modeSegBtnActive: {
    backgroundColor: '#FFFFFF',
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 2,
    elevation: 1,
  },
  modeSegText: {
    fontSize: 12.2,
    fontWeight: '600',
    color: '#6B7280',
  },
  modeSegTextActive: {
    color: '#4F46E5',
    fontWeight: '800',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F3F4F6',
    marginHorizontal: 14,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 38,
    gap: 6,
  },
  searchInput: {
    flex: 1,
    fontSize: 13.5,
    color: '#111827',
    paddingVertical: 0,
  },
  chipRow: {
    paddingHorizontal: 14,
    gap: 7,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    backgroundColor: '#F3F4F6',
  },
  chipActive: {
    backgroundColor: '#4F46E5',
  },
  chipText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#4B5563',
  },
  chipTextActive: {
    color: '#FFFFFF',
  },
  subChip: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    backgroundColor: '#FAFAFA',
  },
  subChipActive: {
    borderColor: '#0F766E',
    backgroundColor: '#F0FDFA',
  },
  subChipText: {
    fontSize: 11.5,
    color: '#6B7280',
    fontWeight: '600',
  },
  subChipTextActive: {
    color: '#0F766E',
  },
  listBody: {
    padding: 14,
    paddingBottom: 32,
    gap: 10,
  },
  drillBannerCard: {
    backgroundColor: '#312E81',
    borderRadius: 14,
    padding: 14,
    gap: 10,
  },
  drillBannerTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  drillBannerTitle: {
    fontSize: 15.5,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  drillBannerNote: {
    fontSize: 12.2,
    color: '#E0E7FF',
    marginTop: 4,
    lineHeight: 18,
  },
  drillStatsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.14)',
  },
  drillStatsText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#6EE7B7',
  },
  drillMiniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#4F46E5',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
  },
  drillMiniBtnText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  seqPill: {
    fontSize: 11,
    fontWeight: '800',
    color: '#FFFFFF',
    backgroundColor: '#4F46E5',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  qCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 13,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    overflow: 'hidden',
  },
  qCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 13,
    gap: 8,
  },
  qMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  motherText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '700',
    color: '#0F766E',
  },
  yearText: {
    fontSize: 11.5,
    color: '#6B7280',
    fontWeight: '600',
  },
  stemPreview: {
    fontSize: 13.8,
    lineHeight: 20,
    color: '#1F2937',
  },
  expandedWrap: {
    paddingHorizontal: 10,
    paddingBottom: 10,
  },
  nextQuestionBtn: {
    marginTop: 8,
    backgroundColor: '#EEF2FF',
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#C7D2FE',
  },
  nextQuestionBtnText: {
    fontSize: 13,
    fontWeight: '800',
    color: '#4F46E5',
  },
});
