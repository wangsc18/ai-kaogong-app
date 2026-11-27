import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import {
  PdfExtractorHandle,
  PdfExtractorWebView,
} from './PdfExtractorWebView';
import { ModuleBadge } from './TagBadge';
import { upsertQuestionsIntoActiveBank } from '../db/database';
import {
  cleanupTempPickedUri,
  pickDocumentSafe,
  SafePickedDocument,
} from '../services/localFileReader';
import {
  parsePdfIntoRealQuestions,
  PdfQuestionParseResult,
} from '../services/pdfQuestionParser';
import { MODULES_L1 } from '../taxonomy/kaogongTaxonomy';
import { ModuleL1 } from '../types/models';

interface Props {
  visible: boolean;
  initialPdfAsset?: SafePickedDocument | null;
  onClose: () => void;
  onImported: (addedCount: number) => void;
}

export function PdfQuestionImportModal({
  visible,
  initialPdfAsset,
  onClose,
  onImported,
}: Props) {
  const extractorRef = useRef<PdfExtractorHandle>(null);

  const [questionPdf, setQuestionPdf] = useState<SafePickedDocument | null>(null);
  const [answerPdf, setAnswerPdf] = useState<SafePickedDocument | null>(null);
  const [preferredModule, setPreferredModule] = useState<ModuleL1 | '自动识别'>('自动识别');
  const [startPageStr, setStartPageStr] = useState<string>('');
  const [endPageStr, setEndPageStr] = useState<string>('');
  const [onlyWithAnswer, setOnlyWithAnswer] = useState<boolean>(false);

  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [parseResult, setParseResult] = useState<PdfQuestionParseResult | null>(null);

  useEffect(() => {
    if (visible) {
      setQuestionPdf(initialPdfAsset || null);
      setAnswerPdf(null);
      setParseResult(null);
      setBusyMsg(null);
      setStartPageStr('');
      setEndPageStr('');
    }
  }, [visible, initialPdfAsset]);

  const handleClose = () => {
    if (busyMsg) return;
    cleanupTempPickedUri(questionPdf?.uri);
    cleanupTempPickedUri(answerPdf?.uri);
    setParseResult(null);
    onClose();
  };

  const handlePickQuestionPdf = async () => {
    try {
      const doc = await pickDocumentSafe(['application/pdf', '*/*']);
      if (doc) {
        setQuestionPdf(doc);
        setParseResult(null);
      }
    } catch (err: any) {
      Alert.alert('选择文件失败', err?.message || String(err));
    }
  };

  const handlePickAnswerPdf = async () => {
    try {
      const doc = await pickDocumentSafe(['application/pdf', '*/*']);
      if (doc) {
        setAnswerPdf(doc);
        setParseResult(null);
      }
    } catch (err: any) {
      Alert.alert('选择文件失败', err?.message || String(err));
    }
  };

  const handleStartParse = async () => {
    if (!questionPdf) {
      Alert.alert('提示', '请先选择要导入题库的刷题集 / 题本 PDF 文件');
      return;
    }
    if (!extractorRef.current) {
      Alert.alert('提示', 'PDF 解析器正在初始化，请稍候一秒再试');
      return;
    }

    const sPage = parseInt(startPageStr.trim(), 10) || undefined;
    const ePage = parseInt(endPageStr.trim(), 10) || undefined;

    try {
      setBusyMsg(`正在读取《${questionPdf.name}》页面内容...`);
      const qExtracted = await extractorRef.current.extractFullPagesForBank(
        questionPdf,
        { startPage: sPage, endPage: ePage, maxScannedPages: 15 },
        (msg) => setBusyMsg(`《${questionPdf.name}》${msg}`)
      );

      let aExtracted = null;
      if (answerPdf) {
        setBusyMsg(`正在读取配套答案《${answerPdf.name}》...`);
        aExtracted = await extractorRef.current.extractFullPagesForBank(
          answerPdf,
          { maxScannedPages: 15 },
          (msg) => setBusyMsg(`《${answerPdf.name}》${msg}`)
        );
      }

      const parsed = await parsePdfIntoRealQuestions({
        questionPdfName: questionPdf.name,
        questionExtracted: qExtracted,
        answerExtracted: aExtracted,
        preferredModule,
        enableAiFallback: true,
        onProgress: (msg) => setBusyMsg(msg),
      });

      if (parsed.questions.length === 0) {
        Alert.alert(
          '未能提取出标准选择题',
          qExtracted.isScannedPdf
            ? '该文件为纯图片扫描版（或纯图形推理图本）。建议先在「设置」配置多模态识图 API Key，或使用电脑端 scripts/import_pdf_workbooks.py 批量转换！'
            : '在该页码范围内未检测到包含完整 A/B/C/D 四个选项的选择题，请检查是否为纯目录页或纯图形题。'
        );
        return;
      }

      setParseResult(parsed);
    } catch (err: any) {
      Alert.alert('PDF 题库解析失败', err?.message || String(err));
    } finally {
      setBusyMsg(null);
    }
  };

  const handleConfirmImport = async () => {
    if (!parseResult) return;
    const finalQuestions = onlyWithAnswer
      ? parseResult.questions.filter((q) => /^[A-D]$/.test(q.answer))
      : parseResult.questions;

    if (finalQuestions.length === 0) {
      Alert.alert('提示', '过滤后没有可入库的带答案题目，可关闭「仅导入含答案题」开关或上传配套答案 PDF。');
      return;
    }

    try {
      setBusyMsg(`正在将 ${finalQuestions.length} 道题写入本地真题库并构建全文检索索引...`);
      const res = await upsertQuestionsIntoActiveBank(
        finalQuestions,
        parseResult.sourceLabel
      );
      cleanupTempPickedUri(questionPdf?.uri);
      cleanupTempPickedUri(answerPdf?.uri);
      setBusyMsg(null);
      Alert.alert(
        '成功并入当前题库 🎉',
        `本次合并写入 ${res.addedOrUpdated} 道题目！\n当前题库总题量：${res.totalCount} 道。\n现在既可在「真题库」按模块/关键词直接刷题，拍错题时也会自动碰撞匹配这批题！`
      );
      onImported(res.addedOrUpdated);
      onClose();
    } catch (err: any) {
      setBusyMsg(null);
      Alert.alert('写入数据库失败', err?.message || String(err));
    }
  };

  const filteredPreviewCount = parseResult
    ? onlyWithAnswer
      ? parseResult.questions.filter((q) => /^[A-D]$/.test(q.answer)).length
      : parseResult.questions.length
    : 0;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={handleClose}>
      <SafeAreaView style={styles.safeArea}>
        <PdfExtractorWebView ref={extractorRef} />

        {/* 顶部栏 */}
        <View style={styles.header}>
          <Pressable
            onPress={() => (parseResult ? setParseResult(null) : handleClose())}
            style={styles.iconBtn}
            disabled={Boolean(busyMsg)}
          >
            <Ionicons
              name={parseResult ? 'arrow-back' : 'close'}
              size={22}
              color="#111827"
            />
          </Pressable>
          <Text style={styles.headerTitle}>
            {parseResult ? '核对解析结果并入库' : '导入 PDF 刷题集并入当前题库'}
          </Text>
          <View style={{ width: 32 }} />
        </View>

        {busyMsg ? (
          <View style={styles.busyWrap}>
            <ActivityIndicator size="large" color="#4F46E5" />
            <Text style={styles.busyTitle}>{busyMsg}</Text>
            <Text style={styles.busySub}>
              正在自动切分题干选项、对齐答案表、映射三级母题考点...
            </Text>
          </View>
        ) : !parseResult ? (
          <ScrollView contentContainerStyle={styles.scrollBody}>
            {/* 步骤 1：选择题本 PDF */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>1. 选择刷题集 / 套卷题本 PDF（必选）</Text>
              <Text style={styles.sectionHint}>
                支持「单本含答案/解析的刷题集」（自动识别后半本详细解析或末尾 11-15.CBADC 答案表），也支持下方配对上传独立答案册！
              </Text>

              {questionPdf ? (
                <View style={styles.pickedBox}>
                  <Ionicons name="document-text" size={22} color="#4F46E5" />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.pickedName} numberOfLines={1}>
                      {questionPdf.name}
                    </Text>
                    {questionPdf.size ? (
                      <Text style={styles.pickedSub}>
                        大小：{(questionPdf.size / (1024 * 1024)).toFixed(2)} MB
                      </Text>
                    ) : null}
                  </View>
                  <Pressable onPress={handlePickQuestionPdf} style={styles.changeBtn}>
                    <Text style={styles.changeBtnText}>更换</Text>
                  </Pressable>
                </View>
              ) : (
                <Pressable style={styles.pickMainBtn} onPress={handlePickQuestionPdf}>
                  <Ionicons name="folder-open-outline" size={22} color="#FFFFFF" />
                  <Text style={styles.pickMainBtnText}>选择刷题集 / 题本 (.pdf)</Text>
                </Pressable>
              )}
            </View>

            {/* 步骤 2：可选附带独立答案/解析分册 PDF */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>
                2. 附带独立《答案/解析篇》PDF（可选 · 题本解析分册时使用）
              </Text>
              <Text style={styles.sectionHint}>
                若上面的 PDF 已经自带答案，无需上传此项；若未带答案也没传解析册，App 还会自动碰撞本地万题真题库尝试反查补全官方答案！
              </Text>

              {answerPdf ? (
                <View style={styles.pickedBox}>
                  <Ionicons name="checkmark-done-circle" size={22} color="#059669" />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.pickedName} numberOfLines={1}>
                      {answerPdf.name}
                    </Text>
                  </View>
                  <Pressable onPress={() => setAnswerPdf(null)} style={styles.removeBtn}>
                    <Text style={styles.removeBtnText}>移除</Text>
                  </Pressable>
                </View>
              ) : (
                <Pressable style={styles.pickSecondaryBtn} onPress={handlePickAnswerPdf}>
                  <Ionicons name="add-circle-outline" size={18} color="#4F46E5" />
                  <Text style={styles.pickSecondaryText}>+ 附带独立答案/解析 PDF（可选）</Text>
                </Pressable>
              )}
            </View>

            {/* 步骤 3：模块归属与页码范围 */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>3. 模块归属与页码范围（可选）</Text>
              <View style={styles.chipWrap}>
                {(['自动识别', ...MODULES_L1] as const).map((m) => {
                  const active = preferredModule === m;
                  return (
                    <Pressable
                      key={m}
                      style={[styles.modChip, active && styles.modChipActive]}
                      onPress={() => setPreferredModule(m)}
                    >
                      <Text style={[styles.modChipText, active && { color: '#FFFFFF' }]}>
                        {m}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={[styles.sectionHint, { marginTop: 12, marginBottom: 6 }]}>
                页码范围（留空默认解析整本；超大扫描版 PDF 建议每次填 15 页分批提取）：
              </Text>
              <View style={styles.pageRangeRow}>
                <TextInput
                  style={styles.pageInput}
                  keyboardType="number-pad"
                  placeholder="起始页 (默认1)"
                  value={startPageStr}
                  onChangeText={setStartPageStr}
                />
                <Text style={{ color: '#6B7280', fontWeight: '700' }}>至</Text>
                <TextInput
                  style={styles.pageInput}
                  keyboardType="number-pad"
                  placeholder="结束页 (默认末页)"
                  value={endPageStr}
                  onChangeText={setEndPageStr}
                />
              </View>
            </View>

            <Pressable style={styles.primaryActionBtn} onPress={handleStartParse}>
              <Ionicons name="analytics-outline" size={18} color="#FFFFFF" />
              <Text style={styles.primaryActionText}>开始解析提取 PDF 题目 →</Text>
            </Pressable>
          </ScrollView>
        ) : (
          <ScrollView contentContainerStyle={styles.scrollBody}>
            {/* 解析统计看板 */}
            <View style={styles.summaryHero}>
              <Text style={styles.summaryTitle}>
                ✨ 从《{parseResult.sourceLabel}》解析出 {parseResult.questions.length} 道题
              </Text>
              <View style={styles.statsGrid}>
                <View style={styles.statBox}>
                  <Text style={styles.statVal}>{parseResult.questions.length}</Text>
                  <Text style={styles.statLbl}>识别完整题数</Text>
                </View>
                <View style={styles.statBox}>
                  <Text style={[styles.statVal, { color: '#34D399' }]}>
                    {parseResult.withAnswerCount}
                  </Text>
                  <Text style={styles.statLbl}>已匹配标准答案</Text>
                </View>
                <View style={styles.statBox}>
                  <Text style={[styles.statVal, { color: '#FBBF24' }]}>
                    {parseResult.withAnalysisCount}
                  </Text>
                  <Text style={styles.statLbl}>含文字解析</Text>
                </View>
              </View>
              {parseResult.backfilledFromLocalBankCount > 0 ? (
                <Text style={styles.backfillTip}>
                  💡 其中有 {parseResult.backfilledFromLocalBankCount} 道题通过碰撞本地万题真题库自动补全了官方答案与深度解析！
                </Text>
              ) : null}
            </View>

            {parseResult.withAnswerCount < parseResult.questions.length ? (
              <View style={styles.card}>
                <View style={styles.switchRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.sectionTitle}>仅导入已匹配标准答案的题目</Text>
                    <Text style={styles.sectionHint}>
                      有 {parseResult.questions.length - parseResult.withAnswerCount} 道题未在 PDF 中检出答案，开启后将自动跳过无答案题
                    </Text>
                  </View>
                  <Switch value={onlyWithAnswer} onValueChange={setOnlyWithAnswer} />
                </View>
              </View>
            ) : null}

            {/* 抽样预览前 5 道题 */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>抽样预览（前 5 题结构化效果）</Text>
              <View style={{ marginTop: 10, gap: 10 }}>
                {parseResult.questions.slice(0, 5).map((q, idx) => (
                  <View key={q.qid} style={styles.previewItem}>
                    <View style={styles.previewMeta}>
                      <Text style={styles.previewIdx}>#{idx + 1}</Text>
                      <ModuleBadge module={q.moduleL1} />
                      <Text style={styles.previewMother} numberOfLines={1}>
                        {q.motherTypeL3}
                      </Text>
                      <Text style={styles.previewAns}>
                        答案：{q.answer || '待定'}
                      </Text>
                    </View>
                    {q.materialText ? (
                      <Text style={styles.previewMat} numberOfLines={2}>
                        📊 材料：{q.materialText}
                      </Text>
                    ) : null}
                    <Text style={styles.previewStem} numberOfLines={3}>
                      {q.stem}
                    </Text>
                    <Text style={styles.previewOpts} numberOfLines={2}>
                      {q.options.map((o) => `${o.key}.${o.text}`).join('  ')}
                    </Text>
                  </View>
                ))}
              </View>
            </View>

            <Pressable style={styles.confirmImportBtn} onPress={handleConfirmImport}>
              <Ionicons name="checkmark-circle" size={20} color="#FFFFFF" />
              <Text style={styles.primaryActionText}>
                确认将 {filteredPreviewCount} 道题增量并入当前题库
              </Text>
            </Pressable>
          </ScrollView>
        )}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F3F4F6',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E5E7EB',
  },
  iconBtn: {
    padding: 4,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#111827',
  },
  busyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    gap: 12,
  },
  busyTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#1F2937',
    textAlign: 'center',
  },
  busySub: {
    fontSize: 12.5,
    color: '#6B7280',
    textAlign: 'center',
  },
  scrollBody: {
    padding: 14,
    paddingBottom: 36,
    gap: 13,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  sectionTitle: {
    fontSize: 14.5,
    fontWeight: '800',
    color: '#111827',
  },
  sectionHint: {
    fontSize: 12,
    color: '#6B7280',
    marginTop: 4,
    lineHeight: 18,
  },
  pickMainBtn: {
    marginTop: 12,
    backgroundColor: '#4F46E5',
    borderRadius: 11,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  pickMainBtnText: {
    fontSize: 14.5,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  pickSecondaryBtn: {
    marginTop: 10,
    backgroundColor: '#EEF2FF',
    borderRadius: 10,
    paddingVertical: 11,
    borderWidth: 1,
    borderColor: '#C7D2FE',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  pickSecondaryText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#4F46E5',
  },
  pickedBox: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#F8FAFC',
    padding: 11,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  pickedName: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#1E293B',
  },
  pickedSub: {
    fontSize: 11.5,
    color: '#64748B',
    marginTop: 2,
  },
  changeBtn: {
    backgroundColor: '#EEF2FF',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 7,
  },
  changeBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#4F46E5',
  },
  removeBtn: {
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 7,
  },
  removeBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#DC2626',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
    marginTop: 10,
  },
  modChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#F3F4F6',
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  modChipActive: {
    backgroundColor: '#4F46E5',
    borderColor: '#4F46E5',
  },
  modChipText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#374151',
  },
  pageRangeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pageInput: {
    flex: 1,
    backgroundColor: '#F9FAFB',
    borderWidth: 1,
    borderColor: '#D1D5DB',
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 13,
    color: '#111827',
  },
  primaryActionBtn: {
    backgroundColor: '#4F46E5',
    borderRadius: 12,
    paddingVertical: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  confirmImportBtn: {
    backgroundColor: '#059669',
    borderRadius: 12,
    paddingVertical: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryActionText: {
    fontSize: 15,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  summaryHero: {
    backgroundColor: '#1E1B4B',
    borderRadius: 15,
    padding: 15,
    gap: 12,
  },
  summaryTitle: {
    fontSize: 15.5,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  statsGrid: {
    flexDirection: 'row',
    backgroundColor: 'rgba(255,255,255,0.09)',
    borderRadius: 11,
    paddingVertical: 10,
  },
  statBox: {
    flex: 1,
    alignItems: 'center',
  },
  statVal: {
    fontSize: 19,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  statLbl: {
    fontSize: 11,
    color: '#C7D2FE',
    marginTop: 2,
  },
  backfillTip: {
    fontSize: 12,
    color: '#A7F3D0',
    lineHeight: 18,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  previewItem: {
    backgroundColor: '#F9FAFB',
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    gap: 4,
  },
  previewMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  previewIdx: {
    fontSize: 12,
    fontWeight: '800',
    color: '#4F46E5',
  },
  previewMother: {
    flex: 1,
    fontSize: 11.5,
    fontWeight: '700',
    color: '#0F766E',
  },
  previewAns: {
    fontSize: 12,
    fontWeight: '800',
    color: '#059669',
  },
  previewMat: {
    fontSize: 11.5,
    color: '#475569',
    backgroundColor: '#F1F5F9',
    padding: 5,
    borderRadius: 5,
  },
  previewStem: {
    fontSize: 13,
    color: '#1F2937',
    lineHeight: 19,
  },
  previewOpts: {
    fontSize: 11.8,
    color: '#6B7280',
  },
});
