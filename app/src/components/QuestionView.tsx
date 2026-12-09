import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { askQuestionInlineTutor } from '../ai/aiClient';
import { loadAISettings } from '../db/database';
import { ChatTurn, ModuleL1, QuestionOption } from '../types/models';

export interface QuestionViewProps {
  sourceBadge?: string;
  moduleL1?: ModuleL1;
  categoryL2?: string;
  motherTypeL3?: string;
  materialText?: string | null;
  materialImageUri?: string | null;
  materialImages?: string[];
  stemText: string;
  stemImages?: string[];
  /** 若为未命中原题库的实拍图，或用户手动切到看实拍原图 */
  capturedStemImageUri?: string | null;
  isMatchedCleanQuestion?: boolean;
  options: QuestionOption[];
  correctAnswer: string;
  previousWrongAnswer?: string;
  /** 若该题在当前定制题单中已作答过，重新展开时自动恢复之前选的选项与揭晓状态 */
  initialSelectedAnswer?: string | null;
  fastTips?: string;
  analysisText?: string;
  /** 是否默认直接展开答案解析（错题浏览模式 vs 遮挡刷题模式） */
  defaultRevealAnswer?: boolean;
  onAttemptComplete?: (result: {
    selectedAnswer: string;
    isCorrect: boolean;
    timeSpentSec: number;
  }) => void;
  /** 刷题页做错时一键加入错题本能力 */
  isSavedToMistakes?: boolean;
  onAddToMistakes?: (
    wrongAnswer: string,
    timeSpentSec: number,
    chatHistory: ChatTurn[]
  ) => void | Promise<void>;
  onOpenSavedMistake?: () => void;
  /** 是否在解析区下方开启「当场追问 AI 私教」面板 */
  enableInlineTutor?: boolean;
  initialChatHistory?: ChatTurn[];
  onInlineChatChange?: (nextHistory: ChatTurn[]) => void;
}

export function QuestionView({
  sourceBadge,
  moduleL1,
  categoryL2,
  motherTypeL3,
  materialText,
  materialImageUri,
  materialImages,
  stemText,
  stemImages,
  capturedStemImageUri,
  isMatchedCleanQuestion,
  options,
  correctAnswer,
  previousWrongAnswer,
  initialSelectedAnswer,
  fastTips,
  analysisText,
  defaultRevealAnswer = false,
  onAttemptComplete,
  isSavedToMistakes = false,
  onAddToMistakes,
  onOpenSavedMistake,
  enableInlineTutor = false,
  initialChatHistory,
  onInlineChatChange,
}: QuestionViewProps) {
  const normInitSel = initialSelectedAnswer ? initialSelectedAnswer.trim().toUpperCase() : null;
  const normCorrect = (correctAnswer || '').trim().toUpperCase();
  const [selected, setSelected] = useState<string | null>(normInitSel);
  const [revealed, setRevealed] = useState<boolean>(
    defaultRevealAnswer || Boolean(normInitSel)
  );
  const [addingMistake, setAddingMistake] = useState<boolean>(false);
  const [inlineChat, setInlineChat] = useState<ChatTurn[]>(initialChatHistory || []);
  const [tutorOpen, setTutorOpen] = useState<boolean>(
    Boolean(
      (initialChatHistory && initialChatHistory.length > 0) ||
        (normInitSel && normInitSel !== normCorrect)
    )
  );
  const [tutorInput, setTutorInput] = useState<string>('');
  const [tutorBusy, setTutorBusy] = useState<boolean>(false);
  const [showCapturedPhoto, setShowCapturedPhoto] = useState<boolean>(
    Boolean(capturedStemImageUri && !isMatchedCleanQuestion)
  );
  const [expandMaterial, setExpandMaterial] = useState<boolean>(true);
  const [zoomImageUri, setZoomImageUri] = useState<string | null>(null);
  const startTimeRef = useRef<number>(Date.now());
  const elapsedSecRef = useRef<number>(0);

  useEffect(() => {
    const initSel = initialSelectedAnswer ? initialSelectedAnswer.trim().toUpperCase() : null;
    const targetCorrect = (correctAnswer || '').trim().toUpperCase();
    setSelected(initSel);
    setRevealed(defaultRevealAnswer || Boolean(initSel));
    setInlineChat(initialChatHistory || []);
    setTutorOpen(
      Boolean(
        (initialChatHistory && initialChatHistory.length > 0) ||
          (initSel && initSel !== targetCorrect)
      )
    );
    setTutorInput('');
    setShowCapturedPhoto(Boolean(capturedStemImageUri && !isMatchedCleanQuestion));
    startTimeRef.current = Date.now();
    elapsedSecRef.current = 0;
  }, [
    sourceBadge,
    stemText,
    stemImages?.[0],
    correctAnswer,
    defaultRevealAnswer,
    initialSelectedAnswer,
    capturedStemImageUri,
    isMatchedCleanQuestion,
  ]);

  const handleSelectOption = (key: string) => {
    if (revealed) return;
    const elapsedSec = Math.max(1, Math.round((Date.now() - startTimeRef.current) / 1000));
    elapsedSecRef.current = elapsedSec;
    const upperKey = key.toUpperCase();
    setSelected(upperKey);
    setRevealed(true);
    const isCorrect = upperKey === normCorrect;
    if (!isCorrect && enableInlineTutor) {
      setTutorOpen(true);
    }
    onAttemptComplete?.({
      selectedAnswer: upperKey,
      isCorrect,
      timeSpentSec: elapsedSec,
    });
  };

  const handleSendInlineQuestion = async (presetQ?: string) => {
    const qText = (presetQ ?? tutorInput).trim();
    if (!qText || tutorBusy) return;
    setTutorBusy(true);
    setTutorOpen(true);

    const now = Date.now();
    const userTurn: ChatTurn = { role: 'user', content: qText, timestamp: now };
    const optimistic = [...inlineChat, userTurn];
    setInlineChat(optimistic);
    if (!presetQ) setTutorInput('');

    try {
      const settings = await loadAISettings();
      const reply = await askQuestionInlineTutor({
        moduleL1,
        categoryL2,
        motherTypeL3,
        materialText,
        materialImages,
        stemText,
        stemImages,
        options,
        correctAnswer: normCorrect,
        mySelectedAnswer: selected || previousWrongAnswer || null,
        fastTips,
        analysisText,
        chatHistory: inlineChat,
        userQuestion: qText,
        settings,
      });
      const aiTurn: ChatTurn = {
        role: 'assistant',
        content: reply,
        timestamp: Date.now(),
      };
      const updated = [...optimistic, aiTurn];
      setInlineChat(updated);
      onInlineChatChange?.(updated);
    } catch (err: any) {
      // 恢复到发送前的聊天记录并保留输入文本，方便配置好 Key 后重发
      setInlineChat(inlineChat);
      if (!presetQ) setTutorInput(qText);
      Alert.alert('AI 答疑提示', err?.message || String(err));
    } finally {
      setTutorBusy(false);
    }
  };

  return (
    <View style={styles.container}>
      {/* 顶部来源与双轨视图切换 */}
      {(sourceBadge || (isMatchedCleanQuestion && capturedStemImageUri)) && (
        <View style={styles.topRow}>
          {sourceBadge ? (
            <View style={styles.sourcePill}>
              <Text style={styles.sourceText} numberOfLines={1}>
                {sourceBadge}
              </Text>
            </View>
          ) : (
            <View />
          )}

          {isMatchedCleanQuestion && capturedStemImageUri ? (
            <Pressable
              style={styles.switchTrackBtn}
              onPress={() => setShowCapturedPhoto((v) => !v)}
            >
              <Ionicons
                name={showCapturedPhoto ? 'document-text-outline' : 'image-outline'}
                size={13}
                color="#4338CA"
              />
              <Text style={styles.switchTrackText}>
                {showCapturedPhoto ? '切回无笔迹原题' : '对照我的实拍图'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}

      {/* 共享统计材料区（资料分析） */}
      {(materialText || materialImageUri || (materialImages && materialImages.length > 0)) && (
        <View style={styles.materialCard}>
          <Pressable
            style={styles.materialHeader}
            onPress={() => setExpandMaterial((v) => !v)}
          >
            <Text style={styles.materialHeaderTitle}>📊 统计材料与图表（点击折叠/展开）</Text>
            <Ionicons
              name={expandMaterial ? 'chevron-up' : 'chevron-down'}
              size={16}
              color="#4B5563"
            />
          </Pressable>
          {expandMaterial && (
            <View style={styles.materialBody}>
              {materialImageUri ? (
                <Pressable onPress={() => setZoomImageUri(materialImageUri)}>
                  <Image
                    source={{ uri: materialImageUri }}
                    style={styles.capturedImage}
                    resizeMode="contain"
                  />
                </Pressable>
              ) : null}
              {materialImages?.map((imgUri, idx) => (
                <Pressable key={idx} onPress={() => setZoomImageUri(imgUri)}>
                  <Image
                    source={{ uri: imgUri }}
                    style={styles.capturedImage}
                    resizeMode="contain"
                  />
                </Pressable>
              ))}
              {materialText ? <Text style={styles.materialText}>{materialText}</Text> : null}
            </View>
          )}
        </View>
      )}

      {/* 实拍裁剪图展示（模考题默认展示，命中真题时可手动切换对照） */}
      {showCapturedPhoto && capturedStemImageUri ? (
        <Pressable
          style={styles.photoBox}
          onPress={() => setZoomImageUri(capturedStemImageUri)}
        >
          <Image
            source={{ uri: capturedStemImageUri }}
            style={styles.capturedImage}
            resizeMode="contain"
          />
        </Pressable>
      ) : null}

      {/* 题干 */}
      <Text style={styles.stemText}>{stemText}</Text>

      {/* 题库自带高清配图（如图形推理题干与ABCD图形区、几何题图等，支持点击全屏放大） */}
      {!showCapturedPhoto && stemImages && stemImages.length > 0 ? (
        <View style={styles.stemImagesWrap}>
          {stemImages.map((imgUri, idx) => (
            <Pressable
              key={idx}
              style={styles.diagramCard}
              onPress={() => setZoomImageUri(imgUri)}
            >
              <Image
                source={{ uri: imgUri }}
                style={styles.diagramImage}
                resizeMode="contain"
              />
              <Text style={styles.zoomHintText}>🔍 点击图片可全屏放大查看细节</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {/* 可交互 A/B/C/D 选项列表 */}
      <View style={styles.optionsWrap}>
        {options.map((opt) => {
          const optKey = opt.key.toUpperCase();
          const normCorrect = (correctAnswer || '').trim().toUpperCase();
          const isCorrectOpt = optKey === normCorrect;
          const isSelectedOpt = selected === optKey;

          let cardStyle = styles.optDefault;
          let keyCircleStyle = styles.keyCircleDefault;
          let keyTextStyle = styles.keyTextDefault;

          if (revealed) {
            if (isCorrectOpt) {
              cardStyle = styles.optCorrect;
              keyCircleStyle = styles.keyCircleCorrect;
              keyTextStyle = styles.keyTextActive;
            } else if (isSelectedOpt) {
              cardStyle = styles.optWrong;
              keyCircleStyle = styles.keyCircleWrong;
              keyTextStyle = styles.keyTextActive;
            }
          }

          return (
            <Pressable
              key={optKey}
              style={[styles.optBase, cardStyle]}
              onPress={() => handleSelectOption(optKey)}
            >
              <View style={[styles.keyCircleBase, keyCircleStyle]}>
                <Text style={keyTextStyle}>{optKey}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.optText}>{opt.text}</Text>
                {revealed && previousWrongAnswer === optKey && !isCorrectOpt ? (
                  <Text style={styles.prevWrongHint}>曾错选此项</Text>
                ) : null}
              </View>
              {revealed && isCorrectOpt ? (
                <Ionicons name="checkmark-circle" size={20} color="#059669" />
              ) : null}
              {revealed && isSelectedOpt && !isCorrectOpt ? (
                <Ionicons name="close-circle" size={20} color="#DC2626" />
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {/* 手动揭晓/遮挡答案开关 */}
      {!revealed ? (
        <Pressable style={styles.revealBtn} onPress={() => setRevealed(true)}>
          <Ionicons name="eye-outline" size={16} color="#4F46E5" />
          <Text style={styles.revealBtnText}>先不选，直接展开秒杀解析</Text>
        </Pressable>
      ) : (
        <View style={styles.analysisCard}>
          <View style={styles.ansSummaryRow}>
            <Text style={styles.ansSummaryText}>
              标准答案：<Text style={styles.ansGreen}>{normCorrect || '?'}</Text>
            </Text>
            {selected ? (
              <Text
                style={[
                  styles.attemptTag,
                  selected === normCorrect ? styles.attemptRight : styles.attemptWrong,
                ]}
              >
                本次作答：{selected}（{selected === normCorrect ? '正确' : '答错'}）
              </Text>
            ) : previousWrongAnswer ? (
              <Text style={[styles.attemptTag, styles.attemptWrong]}>
                原错选：{previousWrongAnswer}
              </Text>
            ) : null}
          </View>

          {/* 刷题页做错（或没思路/有追问）时：一键加入错题本 */}
          {onAddToMistakes ? (
            isSavedToMistakes ? (
              <View style={styles.savedMistakeBanner}>
                <View style={styles.savedMistakeLeft}>
                  <Ionicons name="checkmark-circle" size={17} color="#059669" />
                  <Text style={styles.savedMistakeText}>
                    已收入错题本（已纳入记忆曲线复习）
                  </Text>
                </View>
                {onOpenSavedMistake ? (
                  <Pressable
                    style={styles.openSavedMistakeBtn}
                    onPress={onOpenSavedMistake}
                  >
                    <Text style={styles.openSavedMistakeBtnText}>错题卡 →</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : !selected || selected !== normCorrect || inlineChat.length > 0 ? (
              <Pressable
                style={[styles.addToMistakeBtn, addingMistake && { opacity: 0.65 }]}
                disabled={addingMistake}
                onPress={async () => {
                  if (addingMistake) return;
                  setAddingMistake(true);
                  try {
                    const spent =
                      elapsedSecRef.current ||
                      Math.max(1, Math.round((Date.now() - startTimeRef.current) / 1000));
                    await onAddToMistakes(selected || '', spent, inlineChat);
                  } finally {
                    setAddingMistake(false);
                  }
                }}
              >
                <Ionicons name="bookmark" size={15} color="#FFFFFF" />
                <Text style={styles.addToMistakeBtnText}>
                  {addingMistake
                    ? '正在收入错题本...'
                    : selected && selected !== normCorrect
                    ? `答错了（错选 ${selected}）· 一键加入错题本`
                    : !selected
                    ? '没思路 · 一键加入错题本'
                    : '连同答疑记录加入错题本'}
                </Text>
              </Pressable>
            ) : null
          ) : null}

          {fastTips ? (
            <View style={styles.fastTipBanner}>
              <Text style={styles.fastTipTitle}>⚡ 考场秒杀 / 防坑口诀</Text>
              <Text style={styles.fastTipBody}>{fastTips}</Text>
            </View>
          ) : null}

          {analysisText ? (
            <View style={styles.detailBox}>
              <Text style={styles.detailTitle}>实战拆解步骤</Text>
              <Text style={styles.detailBody}>{analysisText}</Text>
            </View>
          ) : null}

          {/* 当场追问 AI 私教多轮答疑区 */}
          {enableInlineTutor ? (
            !tutorOpen && inlineChat.length === 0 ? (
              <Pressable
                style={styles.openTutorToggleBtn}
                onPress={() => setTutorOpen(true)}
              >
                <Ionicons name="chatbubble-ellipses-outline" size={15} color="#4F46E5" />
                <Text style={styles.openTutorToggleText}>
                  对本题还有疑问？当场追问 AI 私教
                </Text>
              </Pressable>
            ) : (
              <View style={styles.inlineTutorBox}>
                <View style={styles.inlineTutorHeader}>
                  <Ionicons name="sparkles" size={15} color="#4F46E5" />
                  <Text style={styles.inlineTutorTitle}>
                    当场追问 AI 私教
                    {stemImages && stemImages.length > 0 ? '（已附带本题原图）' : ''}
                  </Text>
                </View>

                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.inlinePromptRow}
                >
                  {[
                    ...(selected && selected !== normCorrect
                      ? [`为什么我选的 ${selected} 项不对？`]
                      : []),
                    '考场第一眼怎么看出破题点？',
                    '帮我用最通俗的话再讲一遍',
                  ].map((prompt) => (
                    <Pressable
                      key={prompt}
                      style={styles.inlinePromptChip}
                      disabled={tutorBusy}
                      onPress={() => handleSendInlineQuestion(prompt)}
                    >
                      <Text style={styles.inlinePromptChipText}>{prompt}</Text>
                    </Pressable>
                  ))}
                </ScrollView>

                {inlineChat.length > 0 ? (
                  <View style={styles.inlineChatList}>
                    {inlineChat.map((turn, idx) => (
                      <View
                        key={`${turn.timestamp}_${idx}`}
                        style={[
                          styles.inlineBubble,
                          turn.role === 'user'
                            ? styles.inlineUserBubble
                            : styles.inlineAiBubble,
                        ]}
                      >
                        <Text
                          style={[
                            styles.inlineBubbleText,
                            turn.role === 'user' && { color: '#FFFFFF' },
                          ]}
                        >
                          {turn.content}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}

                <View style={styles.inlineInputRow}>
                  <TextInput
                    style={styles.inlineInput}
                    placeholder="直接问：为什么 B 属于偷换概念 / 这题怎么秒杀..."
                    value={tutorInput}
                    onChangeText={setTutorInput}
                    editable={!tutorBusy}
                    onSubmitEditing={() => handleSendInlineQuestion()}
                    returnKeyType="send"
                  />
                  <Pressable
                    style={[styles.inlineSendBtn, tutorBusy && { opacity: 0.65 }]}
                    disabled={tutorBusy}
                    onPress={() => handleSendInlineQuestion()}
                  >
                    {tutorBusy ? (
                      <ActivityIndicator size="small" color="#FFFFFF" />
                    ) : (
                      <Ionicons name="send" size={15} color="#FFFFFF" />
                    )}
                  </Pressable>
                </View>
              </View>
            )
          ) : null}
        </View>
      )}

      {/* 点击配图全屏高清预览弹窗 */}
      <Modal
        visible={Boolean(zoomImageUri)}
        transparent
        animationType="fade"
        onRequestClose={() => setZoomImageUri(null)}
      >
        <Pressable style={styles.zoomBackdrop} onPress={() => setZoomImageUri(null)}>
          {zoomImageUri ? (
            <Image
              source={{ uri: zoomImageUri }}
              style={styles.zoomFullImage}
              resizeMode="contain"
            />
          ) : null}
          <Text style={styles.zoomCloseHint}>轻触任意处关闭大图</Text>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 15,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
    gap: 8,
  },
  sourcePill: {
    backgroundColor: '#EEF2FF',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
    flexShrink: 1,
  },
  sourceText: {
    fontSize: 11.5,
    color: '#4338CA',
    fontWeight: '600',
  },
  switchTrackBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#C7D2FE',
    backgroundColor: '#F5F7FF',
  },
  switchTrackText: {
    fontSize: 11.5,
    color: '#4338CA',
    fontWeight: '600',
  },
  materialCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
    overflow: 'hidden',
  },
  materialHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: '#F1F5F9',
  },
  materialHeaderTitle: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#334155',
  },
  materialBody: {
    padding: 12,
  },
  materialText: {
    fontSize: 13.5,
    lineHeight: 21,
    color: '#334155',
  },
  photoBox: {
    backgroundColor: '#F9FAFB',
    borderRadius: 10,
    padding: 6,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  capturedImage: {
    width: '100%',
    height: 190,
    borderRadius: 6,
  },
  stemText: {
    fontSize: 15.5,
    lineHeight: 24,
    color: '#111827',
    fontWeight: '500',
    marginBottom: 12,
  },
  stemImagesWrap: {
    gap: 8,
    marginBottom: 14,
  },
  diagramCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 10,
    padding: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
  },
  diagramImage: {
    width: '100%',
    height: 215,
  },
  zoomHintText: {
    fontSize: 11,
    color: '#64748B',
    marginTop: 4,
  },
  zoomBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.92)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
  },
  zoomFullImage: {
    width: '100%',
    height: '82%',
  },
  zoomCloseHint: {
    color: '#E2E8F0',
    fontSize: 13,
    fontWeight: '600',
    marginTop: 12,
  },
  optionsWrap: {
    gap: 9,
  },
  optBase: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 11,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1.2,
    gap: 10,
  },
  optDefault: {
    backgroundColor: '#F9FAFB',
    borderColor: '#E5E7EB',
  },
  optCorrect: {
    backgroundColor: '#ECFDF5',
    borderColor: '#10B981',
  },
  optWrong: {
    backgroundColor: '#FEF2F2',
    borderColor: '#EF4444',
  },
  keyCircleBase: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyCircleDefault: {
    backgroundColor: '#E5E7EB',
  },
  keyCircleCorrect: {
    backgroundColor: '#059669',
  },
  keyCircleWrong: {
    backgroundColor: '#DC2626',
  },
  keyTextDefault: {
    fontSize: 13,
    fontWeight: '700',
    color: '#374151',
  },
  keyTextActive: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  optText: {
    fontSize: 14.5,
    lineHeight: 21,
    color: '#1F2937',
  },
  prevWrongHint: {
    fontSize: 11,
    color: '#DC2626',
    marginTop: 2,
    fontWeight: '600',
  },
  revealBtn: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: '#EEF2FF',
  },
  revealBtnText: {
    fontSize: 13,
    color: '#4F46E5',
    fontWeight: '600',
  },
  analysisCard: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: '#E5E7EB',
    gap: 10,
  },
  ansSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  ansSummaryText: {
    fontSize: 14.5,
    fontWeight: '700',
    color: '#111827',
  },
  ansGreen: {
    color: '#059669',
    fontSize: 16.5,
    fontWeight: '800',
  },
  attemptTag: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  attemptRight: {
    backgroundColor: '#D1FAE5',
    color: '#065F46',
  },
  attemptWrong: {
    backgroundColor: '#FEE2E2',
    color: '#B91C1C',
  },
  fastTipBanner: {
    backgroundColor: '#FFFBEB',
    borderRadius: 10,
    padding: 11,
    borderWidth: 1,
    borderColor: '#FDE68A',
  },
  fastTipTitle: {
    fontSize: 12.5,
    fontWeight: '800',
    color: '#92400E',
    marginBottom: 4,
  },
  fastTipBody: {
    fontSize: 13.5,
    lineHeight: 20,
    color: '#78350F',
  },
  detailBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    padding: 11,
  },
  detailTitle: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#334155',
    marginBottom: 4,
  },
  detailBody: {
    fontSize: 13.8,
    lineHeight: 21.5,
    color: '#1E293B',
  },
  addToMistakeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#DC2626',
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 10,
  },
  addToMistakeBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
  savedMistakeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#6EE7B7',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  savedMistakeLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flex: 1,
  },
  savedMistakeText: {
    fontSize: 12.2,
    fontWeight: '700',
    color: '#065F46',
  },
  openSavedMistakeBtn: {
    backgroundColor: '#059669',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
  },
  openSavedMistakeBtnText: {
    color: '#FFFFFF',
    fontSize: 11.5,
    fontWeight: '800',
  },
  openTutorToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 9,
    borderRadius: 9,
    backgroundColor: '#F5F3FF',
    borderWidth: 1,
    borderColor: '#DDD6FE',
  },
  openTutorToggleText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#5B21B6',
  },
  inlineTutorBox: {
    backgroundColor: '#F5F7FF',
    borderRadius: 11,
    padding: 11,
    borderWidth: 1,
    borderColor: '#C7D2FE',
    gap: 8,
  },
  inlineTutorHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  inlineTutorTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: '#312E81',
  },
  inlinePromptRow: {
    gap: 6,
    paddingVertical: 2,
  },
  inlinePromptChip: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#C7D2FE',
    borderRadius: 13,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  inlinePromptChipText: {
    fontSize: 11.5,
    fontWeight: '600',
    color: '#4338CA',
  },
  inlineChatList: {
    gap: 7,
  },
  inlineBubble: {
    padding: 9,
    borderRadius: 10,
    maxWidth: '94%',
  },
  inlineUserBubble: {
    alignSelf: 'flex-end',
    backgroundColor: '#4F46E5',
  },
  inlineAiBubble: {
    alignSelf: 'flex-start',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  inlineBubbleText: {
    fontSize: 13,
    lineHeight: 19.5,
    color: '#1E293B',
  },
  inlineInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  inlineInput: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12.8,
    color: '#0F172A',
  },
  inlineSendBtn: {
    width: 37,
    height: 37,
    borderRadius: 9,
    backgroundColor: '#4F46E5',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
