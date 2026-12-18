import type { DbClient } from '../db/database.js';
import type { ExamPhase } from '../../shared/examClock.js';
import { DEMO_CET4_EXAM_SECTIONS } from '../../shared/demo/examDemoPaper.js';
import { examSectionTitle, type ExamSection } from '../../shared/examPaper.js';

const LISTENING_TYPES = ['listen_news', 'listen_conversation', 'listen_passage', 'listen_lecture'];
const SECOND_HALF_TYPES = ['word_bank', 'paragraph_match', 'cet_reading', 'zh_en'];
const FREE_EXAM_TYPES = ['cloze','netem_reading','order','underlined_en_zh','reply','table','headings','passage_en_zh','invitation','chart'];
const ALL_TYPES = [
  'cet_essay',
  ...LISTENING_TYPES,
  ...SECOND_HALF_TYPES,
  ...FREE_EXAM_TYPES,
];

const visibleTypes: Partial<Record<ExamPhase, string[]>> = {
  PRE_CHECK: ['cet_essay'],
  WRITING: ['cet_essay'],
  LISTENING: LISTENING_TYPES,
  LISTENING_BUFFER: LISTENING_TYPES,
  COLLECT_CARD_1: SECOND_HALF_TYPES,
  READING_TRANSLATION: SECOND_HALF_TYPES,
  FREE_EXAM: FREE_EXAM_TYPES,
  FINISHED: ALL_TYPES,
};

/** Polls with knownPhase omit the booklet, but must still seal every hidden answer and annotation. */
export async function visibleExamItems(db: DbClient, paperId: string, phase: ExamPhase, demo: boolean) {
  const types = visibleTypes[phase] ?? [];
  if (demo) {
    return new Set(DEMO_CET4_EXAM_SECTIONS
      .filter(section => types.includes(section.type))
      .flatMap(section => section.questions.map(question => question.id)));
  }
  // CET4 exam content is gated by the attempt's paper readiness (formal or personal),
  // not by individual publish flags. Reserved/free exams keep the legacy item gate.
  const publishableOnly = await requiresItemPublishable(db, paperId);
  const rows = await db.query(
    publishableOnly
      ? `SELECT i.item_id, i.type FROM items i WHERE i.paper_id=$1 AND (
           i.item_publishable=1 OR (
             (i.audio_mapping IS NULL OR i.audio_mapping='')
             AND i.type NOT LIKE 'listen_%'
             AND i.transcription_state='reviewed'
             AND i.key_state='reviewed'
             AND i.evidence_state='reviewed'
           )
         )`
      : 'SELECT item_id, type FROM items WHERE paper_id=$1',
    [paperId],
  );
  const ids = new Set<string>();
  for (const row of rows) if (types.includes(String(row.type))) ids.add(String(row.item_id));
  return ids;
}

async function requiresItemPublishable(db: DbClient, paperId: string): Promise<boolean> {
  const paper = await db.queryOne<{ exam: string }>('SELECT exam FROM papers WHERE paper_id=$1', [
    paperId,
  ]);
  return String(paper?.exam ?? '') !== 'CET4';
}

interface Material {
  directions?: string;
  chinese?: string;
  title?: string;
  wordBank?: string[];
  paragraphs?: (string | { label: string; sentences: { text: string }[] })[];
}

export async function examSections(db: DbClient, paperId: string, phase: ExamPhase): Promise<ExamSection[]> {
  const sections = new Map<string, ExamSection>();
  const publishableOnly = await requiresItemPublishable(db, paperId);
  const rows = await db.query(
    `SELECT i.item_id, i.printed_no, i.type, i.payload_json, m.material_id, m.content_json
       FROM items i JOIN materials m ON i.section_material_id=m.material_id
      WHERE i.paper_id=$1 ${
        publishableOnly
          ? `AND (
               i.item_publishable=1 OR (
                 (i.audio_mapping IS NULL OR i.audio_mapping='')
                 AND i.type NOT LIKE 'listen_%'
                 AND i.transcription_state='reviewed'
                 AND i.key_state='reviewed'
                 AND i.evidence_state='reviewed'
               )
             )`
          : ''
      }
      ORDER BY i.paper_order`,
    [paperId],
  );
  for (const row of rows) {
    const id = String(row.material_id);
    const type = String(row.type);
    if (!visibleTypes[phase]?.includes(type)) continue;
    let section = sections.get(id);
    if (!section) {
      const content: Material = JSON.parse(String(row.content_json || '{}'));
      const paragraphs = (content.paragraphs ?? []).map((p) =>
        typeof p === 'string'
          ? { label: '', text: p }
          : { label: type === 'paragraph_match' ? p.label : '', text: p.sentences.map((s) => s.text).join(' ') },
      );
      const prompt = content.directions ?? content.chinese;
      if (prompt) paragraphs.push({ label: '', text: prompt });
      section = {
        id,
        type,
        title: examSectionTitle(type),
        paragraphs,
        words: content.wordBank ?? [],
        questions: [],
      };
      if (type === 'paragraph_match' && content.title) section.title += ' · ' + content.title;
      sections.set(id, section);
    }
    const payload: { stem?: string; options?: { key: string; text: string }[] } = JSON.parse(
      String(row.payload_json || '{}'),
    );
    const options = (payload.options ?? []).map(({ key, text }) => ({ key, text }));
    section.questions.push({
      id: String(row.item_id),
      no: Number(row.printed_no),
      stem: payload.stem ?? '',
      options,
      choices:
        type === 'word_bank'
          ? section.words.map((w) => w[0])
          : type === 'paragraph_match'
            ? section.paragraphs.map((p) => p.label)
            : options.map((o) => o.key),
    });
  }
  return Array.from(sections.values());
}

export async function objectiveReview(
  db: DbClient,
  paperId: string,
  answers: { itemId: string; answer: string | null }[],
) {
  const chosen = new Map(answers.map((a) => [a.itemId, a.answer]));
  return (await db.query(`SELECT item_id, printed_no, (payload_json::jsonb ->> 'answerKey') AS correct
    FROM items WHERE paper_id=$1 AND printed_no IS NOT NULL ORDER BY paper_order`, [paperId]))
    .filter((row) => row.correct)
    .map((row) => ({
      no: Number(row.printed_no),
      correct: String(row.correct),
      chosen: chosen.get(String(row.item_id)) ?? null,
    }));
}
