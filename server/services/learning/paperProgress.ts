import type { DbClient } from '../../db/database.js';
import type {
  PaperProgressResponse,
  PaperProgressSummary,
  PaperResumeTarget,
} from '../../../shared/learning/paperProgress.js';
import { getOfficialPaperCatalog } from '../officialPaperLoader.js';
import { loadUnmasteredMistakeCountsByPaper } from '../mobileReview.js';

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
  if (type === 'zh_en' || type === 'translation') return '翻译练习';
  if (type === 'cet_essay' || type === 'essay') return '写作练习';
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
  const [paperRows, itemRows, stateRows, examRows, mistakeCountByPaper] = await Promise.all([
    db.query<{ paper_id: string; current_paper_version: string }>(
      `SELECT paper_id, current_paper_version FROM papers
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
      attempt_id: string;
      paper_id: string;
      paper_version: string;
      current_paper_version: string;
      item_id: string;
      draft_answer: string | null;
      draft_text: string | null;
      checked_at: string | null;
      updated_at: string;
    }>(
      `SELECT a.attempt_id, a.paper_id, a.paper_version, p.current_paper_version,
              st.item_id, st.draft_answer, st.draft_text, st.checked_at, st.updated_at
         FROM attempt_item_states st
         JOIN attempts a ON a.attempt_id = st.attempt_id
         JOIN papers p ON p.paper_id = a.paper_id
        WHERE a.user_id = $1
          AND a.mode = 'practice'
          AND a.status <> 'aborted'
          AND p.is_fixture = 0
          AND p.exam = 'CET4'
        ORDER BY st.updated_at DESC, a.started_at_ms DESC`,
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
    loadUnmasteredMistakeCountsByPaper(db, userId),
  ]);

  const itemMetaById = new Map<string, ItemMeta>();
  const itemsByPaper = new Map<string, ItemMeta[]>();
  for (const row of itemRows) {
    const paperId = String(row.paper_id);
    const meta: ItemMeta = {
      itemId: String(row.item_id),
      paperId,
      type: String(row.type ?? ''),
      printedNo:
        row.printed_no === null || row.printed_no === undefined ? null : Number(row.printed_no),
      materialId: row.section_material_id ? String(row.section_material_id) : null,
      segmentId: row.segment_id ? String(row.segment_id) : null,
    };
    itemMetaById.set(meta.itemId, meta);
    const list = itemsByPaper.get(paperId) ?? [];
    list.push(meta);
    itemsByPaper.set(paperId, list);
  }

  // R07: Compute each paper's exact practiceable item set from the authoritative catalog
  // so completionPct reaches 100% when every actually available item is answered.
  const practiceableByPaper = new Map<string, Set<string>>();
  await Promise.all(
    paperRows.map(async (p) => {
      const paperId = String(p.paper_id);
      const allPaperItems = itemsByPaper.get(paperId) ?? [];
      const catalog = await getOfficialPaperCatalog(db, paperId, true).catch(() => null);
      if (!catalog) {
        practiceableByPaper.set(paperId, new Set(allPaperItems.map((it) => it.itemId)));
        return;
      }
      const allowedMaterials = new Set(
        catalog.readingMaterials.filter((m) => m.publishable).map((m) => m.materialId),
      );
      const allowedSegments = new Set(
        catalog.listeningSegments
          .filter((s) => s.practiceReady || s.publishable)
          .map((s) => s.segmentId),
      );
      const allowedSubjectiveIds = new Set(
        (catalog.subjective ?? []).map((s) => s.itemId),
      );
      const hasWordBank = Boolean(catalog.wordBank);
      const set = new Set<string>();
      for (const item of allPaperItems) {
        if (item.type === 'word_bank') {
          if (hasWordBank) set.add(item.itemId);
        } else if (item.type.startsWith('listen_')) {
          if (item.segmentId && allowedSegments.has(item.segmentId)) set.add(item.itemId);
        } else if (
          item.type === 'cet_essay' ||
          item.type === 'zh_en' ||
          item.type === 'essay' ||
          item.type === 'translation'
        ) {
          if (allowedSubjectiveIds.has(item.itemId)) set.add(item.itemId);
        } else if (item.materialId && allowedMaterials.has(item.materialId)) {
          set.add(item.itemId);
        }
      }
      practiceableByPaper.set(paperId, set);
    }),
  );

  const answeredByPaper = new Map<string, Set<string>>();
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
    const practiceable = practiceableByPaper.get(paperId);
    if (practiceable && !practiceable.has(itemId)) continue;

    const hasDraftAnswer = typeof row.draft_answer === 'string' && row.draft_answer.trim().length > 0;
    const hasDraftText = typeof row.draft_text === 'string' && row.draft_text.trim().length > 0;
    const hasChecked = Boolean(row.checked_at);
    const isAnswered = hasChecked || hasDraftAnswer || hasDraftText;
    if (!isAnswered) continue;

    ensureAnsweredSet(paperId).add(itemId);

    // Only resume attempts belonging to the current paper version so R12 & item bindings stay valid.
    if (String(row.paper_version) === String(row.current_paper_version)) {
      const updatedAt = String(row.updated_at ?? '');
      const prev = lastActivityByPaper.get(paperId);
      if (!prev || updatedAt > prev.updatedAt) {
        lastActivityByPaper.set(paperId, {
          attemptId: String(row.attempt_id),
          paperVersion: String(row.paper_version),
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
  }

  const submittedExamCountByPaper = new Map<string, number>();
  for (const exam of examRows) {
    const paperId = String(exam.paper_id);
    submittedExamCountByPaper.set(paperId, (submittedExamCountByPaper.get(paperId) ?? 0) + 1);
    const snapshot = parseJsonObject(exam.frozen_snapshot_json);
    const answers = Array.isArray(snapshot.answers) ? snapshot.answers : [];
    const answeredSet = ensureAnsweredSet(paperId);
    const practiceable = practiceableByPaper.get(paperId);
    for (const raw of answers) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const itemId = typeof obj.itemId === 'string' ? obj.itemId : '';
      const hasVal =
        (typeof obj.answer === 'string' && obj.answer.trim().length > 0) ||
        (typeof obj.text === 'string' && obj.text.trim().length > 0);
      if (itemId && hasVal && itemMetaById.has(itemId) && (!practiceable || practiceable.has(itemId))) {
        answeredSet.add(itemId);
      }
    }
  }

  const papers: PaperProgressSummary[] = paperRows.map((p) => {
    const paperId = String(p.paper_id);
    const totalItems = practiceableByPaper.get(paperId)?.size ?? 0;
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
