import type { DbClient } from '../../db/database.js';
import type {
  PaperProgressResponse,
  PaperProgressSummary,
  PaperResumeTarget,
} from '../../../shared/learning/paperProgress.js';

interface ItemMeta {
  itemId: string;
  paperId: string;
  type: string;
  printedNo: number | null;
  materialId: string | null;
  segmentId: string | null;
}

function sectionLabelForType(type: string, printedNo: number | null): string {
  const no = printedNo ? ` · 第 ${printedNo} 题` : '';
  if (type === 'cet_reading' || type === 'netem_reading') return `仔细阅读${no}`;
  if (type === 'paragraph_match') return `段落匹配${no}`;
  if (type === 'word_bank') return printedNo ? `选词填空 · 第 ${printedNo} 空` : '选词填空';
  if (type.startsWith('listen_')) return `听力理解${no}`;
  if (type === 'cet_essay' || type === 'zh_en' || type === 'essay' || type === 'translation') {
    return '写作与翻译';
  }
  return printedNo ? `第 ${printedNo} 题` : '继续练习';
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function getPaperProgress(
  db: DbClient,
  userId: string,
): Promise<PaperProgressResponse> {
  const [paperRows, itemRows, stateRows, examRows, masteryRows] = await Promise.all([
    db.query<{ paper_id: string }>(
      `SELECT paper_id FROM papers
        WHERE is_fixture = 0 AND exam = 'CET4'
        ORDER BY exam_year DESC, paper_id ASC`,
    ),
    db.query<{
      item_id: string;
      paper_id: string;
      type: string;
      printed_no: number | string | null;
      section_material_id: string | null;
      segment_id: string | null;
    }>(
      `SELECT i.item_id, i.paper_id, i.type, i.printed_no, i.section_material_id, i.segment_id
         FROM items i
         JOIN papers p ON p.paper_id = i.paper_id
        WHERE p.is_fixture = 0 AND p.exam = 'CET4'`,
    ),
    db.query<{
      paper_id: string;
      item_id: string;
      draft_answer: string | null;
      draft_text: string | null;
      checked_at: string | null;
      is_correct: number | string | null;
      confidence: string | null;
      updated_at: string;
    }>(
      `SELECT a.paper_id, st.item_id, st.draft_answer, st.draft_text, st.checked_at,
              st.is_correct, st.confidence, st.updated_at
         FROM attempt_item_states st
         JOIN attempts a ON a.attempt_id = st.attempt_id
         JOIN papers p ON p.paper_id = a.paper_id
        WHERE a.user_id = $1
          AND a.mode = 'practice'
          AND a.status <> 'aborted'
          AND p.is_fixture = 0
          AND p.exam = 'CET4'
        ORDER BY st.updated_at DESC`,
      [userId],
    ),
    db.query<{
      paper_id: string;
      submitted_at: string | null;
      frozen_snapshot_json: string | null;
    }>(
      `SELECT a.paper_id, a.submitted_at, a.frozen_snapshot_json
         FROM attempts a
         JOIN papers p ON p.paper_id = a.paper_id
        WHERE a.user_id = $1
          AND a.mode = 'exam'
          AND a.status = 'submitted'
          AND p.is_fixture = 0
          AND p.exam = 'CET4'
        ORDER BY a.submitted_at DESC NULLS LAST`,
      [userId],
    ),
    db.query<{ payload_json: string; created_at: string }>(
      `SELECT payload_json, created_at
         FROM learning_events
        WHERE user_id = $1
          AND event_type = 'mobile.mistake.mastered'
        ORDER BY created_at DESC`,
      [userId],
    ),
  ]);

  const totalByPaper = new Map<string, number>();
  const itemMetaById = new Map<string, ItemMeta>();
  for (const row of itemRows) {
    const paperId = String(row.paper_id);
    totalByPaper.set(paperId, (totalByPaper.get(paperId) ?? 0) + 1);
    itemMetaById.set(String(row.item_id), {
      itemId: String(row.item_id),
      paperId,
      type: String(row.type ?? ''),
      printedNo:
        row.printed_no === null || row.printed_no === undefined ? null : Number(row.printed_no),
      materialId: row.section_material_id ? String(row.section_material_id) : null,
      segmentId: row.segment_id ? String(row.segment_id) : null,
    });
  }

  const masteredItemIds = new Map<string, { mastered: boolean; basedOnMistakeAt: string }>();
  for (const row of masteryRows) {
    const payload = parseJsonObject(row.payload_json);
    const itemId = typeof payload.itemId === 'string' ? payload.itemId : '';
    if (!itemId || masteredItemIds.has(itemId)) continue;
    masteredItemIds.set(itemId, {
      mastered: Boolean(payload.mastered),
      basedOnMistakeAt:
        typeof payload.basedOnMistakeAt === 'string' ? payload.basedOnMistakeAt : String(row.created_at ?? ''),
    });
  }

  const answeredByPaper = new Map<string, Set<string>>();
  const latestMistakeByItem = new Map<string, { paperId: string; updatedAt: string }>();
  const lastActivityByPaper = new Map<string, PaperResumeTarget>();

  const ensureAnsweredSet = (paperId: string): Set<string> => {
    let set = answeredByPaper.get(paperId);
    if (!set) {
      set = new Set<string>();
      answeredByPaper.set(paperId, set);
    }
    return set;
  };

  for (const row of stateRows) {
    const paperId = String(row.paper_id);
    const itemId = String(row.item_id);
    const meta = itemMetaById.get(itemId);
    if (!meta) continue;

    const hasDraftAnswer = typeof row.draft_answer === 'string' && row.draft_answer.trim().length > 0;
    const hasDraftText = typeof row.draft_text === 'string' && row.draft_text.trim().length > 0;
    const hasChecked = Boolean(row.checked_at);
    const isAnswered = hasChecked || hasDraftAnswer || hasDraftText;
    const updatedAt = String(row.updated_at ?? '');

    if (isAnswered) {
      ensureAnsweredSet(paperId).add(itemId);
      const prev = lastActivityByPaper.get(paperId);
      if (!prev || updatedAt > prev.updatedAt) {
        lastActivityByPaper.set(paperId, {
          itemId: meta.itemId,
          type: meta.type,
          printedNo: meta.printedNo,
          materialId: meta.materialId,
          segmentId: meta.segmentId,
          updatedAt,
          label: sectionLabelForType(meta.type, meta.printedNo),
        });
      }
    }

    const isWrong = row.is_correct !== null && row.is_correct !== undefined && Number(row.is_correct) === 0;
    const isUnsure = row.confidence === 'unsure';
    if ((isWrong || isUnsure) && !latestMistakeByItem.has(itemId)) {
      latestMistakeByItem.set(itemId, { paperId, updatedAt });
    }
  }

  const submittedExamCountByPaper = new Map<string, number>();
  for (const exam of examRows) {
    const paperId = String(exam.paper_id);
    submittedExamCountByPaper.set(paperId, (submittedExamCountByPaper.get(paperId) ?? 0) + 1);
    const snapshot = parseJsonObject(exam.frozen_snapshot_json);
    const answers = Array.isArray(snapshot.answers) ? snapshot.answers : [];
    const answeredSet = ensureAnsweredSet(paperId);
    for (const raw of answers) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const itemId = typeof obj.itemId === 'string' ? obj.itemId : '';
      const hasVal =
        (typeof obj.answer === 'string' && obj.answer.trim().length > 0) ||
        (typeof obj.text === 'string' && obj.text.trim().length > 0);
      if (itemId && hasVal && itemMetaById.has(itemId)) {
        answeredSet.add(itemId);
      }
    }
  }

  const mistakeCountByPaper = new Map<string, number>();
  for (const [itemId, info] of latestMistakeByItem.entries()) {
    const mastery = masteredItemIds.get(itemId);
    if (mastery?.mastered && mastery.basedOnMistakeAt >= info.updatedAt) continue;
    mistakeCountByPaper.set(info.paperId, (mistakeCountByPaper.get(info.paperId) ?? 0) + 1);
  }

  const papers: PaperProgressSummary[] = paperRows.map((p) => {
    const paperId = String(p.paper_id);
    const totalItems = totalByPaper.get(paperId) ?? 0;
    const answeredItems = answeredByPaper.get(paperId)?.size ?? 0;
    const completionPct =
      totalItems > 0 ? Math.min(100, Math.round((answeredItems / totalItems) * 100)) : 0;
    const status: PaperProgressSummary['status'] =
      answeredItems <= 0
        ? 'not_started'
        : totalItems > 0 && answeredItems >= totalItems
          ? 'completed'
          : 'in_progress';
    return {
      paperId,
      totalItems,
      answeredItems,
      completionPct,
      mistakeCount: mistakeCountByPaper.get(paperId) ?? 0,
      submittedExamCount: submittedExamCountByPaper.get(paperId) ?? 0,
      status,
      lastActivity: lastActivityByPaper.get(paperId) ?? null,
    };
  });

  return { papers };
}
