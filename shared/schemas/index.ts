import { z } from 'zod';
import { PAPER_STROKE_WIDTH_MIN, PAPER_STROKE_WIDTH_MAX } from '../paperInk.js';
import { QUESTION_TYPE_REGISTRY, type ExamKind, type QuestionType } from '../questionTypes.js';

export const ExamKindSchema = z.enum(['CET4', 'CET6', 'NETEM1', 'NETEM2']);

export const QuestionTypeSchema = z.enum(
  Object.keys(QUESTION_TYPE_REGISTRY) as [QuestionType, ...QuestionType[]],
);

export const ReviewStateSchema = z.enum(['pending', 'draft', 'reviewed', 'blocked']);

export const AudioMappingStateSchema = z.enum([
  'verify_listed',
  'verify_shared_or_missing',
  'verified',
  'missing_confirmed',
  'conflict_blocked',
]);

export const RawManifestMaterialSchema = z.object({
  material_id: z.string().min(1),
  type: QuestionTypeSchema,
  template: z.string().min(1),
  source_hash: z.string().nullable(),
  source_locator: z.string().nullable(),
  canonical_material_id: z.string().nullable(),
  transcript_ref: z.string().nullable(),
  review_state: ReviewStateSchema,
});

export const RawManifestItemSchema = z.object({
  item_id: z.string().min(1),
  printed_no: z.number().int().positive().nullable(),
  material_id: z.string().min(1),
  type: QuestionTypeSchema,
  transcription: ReviewStateSchema,
  key_or_rubric: ReviewStateSchema,
  evidence: ReviewStateSchema,
  ai_review: ReviewStateSchema,
  publishable: z.boolean(),
  audio_mapping: AudioMappingStateSchema.optional(),
});

export const RawManifestPaperSchema = z.object({
  paper_id: z.string().min(1),
  exam_year: z.number().int(),
  exam: ExamKindSchema,
  month: z.number().int().min(1).max(12).nullable(),
  variant: z.number().int().min(1).max(3).nullable(),
  source_index: z.string().url(),
  source_confirmed: z.boolean(),
  materials: z.array(RawManifestMaterialSchema),
  items: z.array(RawManifestItemSchema),
});

export const RawManifestSchema = z.object({
  schema_version: z.string(),
  scope: z.string(),
  purpose: z.string(),
  rules: z.record(z.string(), z.string()),
  paper_count: z.number().int().positive(),
  position_count: z.number().int().positive(),
  counts_by_type: z.record(z.string(), z.number().int().nonnegative()),
  papers: z.array(RawManifestPaperSchema),
});

export type RawManifest = z.infer<typeof RawManifestSchema>;
export type RawManifestPaper = z.infer<typeof RawManifestPaperSchema>;

export const AIStatusSchema = z.enum(['verified_llm', 'fallback_unverified']);
export type AIStatus = z.infer<typeof AIStatusSchema>;

export const FallbackReasonSchema = z.enum([
  'missing_api_key',
  'timeout',
  'validation_failed',
  'provider_error',
]);
export type FallbackReason = z.infer<typeof FallbackReasonSchema>;

export const ExplanationDepthSchema = z.enum(['concise', 'step', 'deep']);
export type ExplanationDepth = z.infer<typeof ExplanationDepthSchema>;

export const HintRequestSchema = z.object({
  expectedLevel: z.number().int().min(0).max(4),
  actionId: z.string().min(4).max(128),
});

export const CheckQuestionRequestSchema = z.object({
  selectedAnswer: z.string().min(1).optional(),
  userEvidenceSentenceIds: z.array(z.string()).optional(),
  confidence: z.enum(['sure', 'unsure', 'guess']).optional(),
  actionId: z.string().min(4).max(128).optional(),
});

export const DraftPatchSchema = z.object({
  itemId: z.string().min(1).optional(),
  selectedAnswer: z.string().nullable().optional(),
  textDraft: z.string().optional(),
  userEvidenceSentenceIds: z.array(z.string()).optional(),
  version: z.number().int().nonnegative().optional(),
  strokes: z
    .array(
      z.object({
        strokeId: z.string().min(1),
        anchorType: z.enum(['writing_page', 'reading_range']),
        anchorId: z.string().min(1),
        tool: z.enum(['pen', 'highlighter', 'eraser']),
        color: z.string().min(1),
        width: z.number().min(PAPER_STROKE_WIDTH_MIN).max(PAPER_STROKE_WIDTH_MAX).optional(),
        unit: z.enum(['line_100', 'block_1000']).optional(),
        anchorBlockId: z.string().min(1).max(128).optional(),
        points: z.unknown(),
        deleted: z.boolean().optional(),
      })
      .superRefine((stroke, ctx) => {
        if (stroke.unit === 'block_1000' && !stroke.anchorBlockId) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['anchorBlockId'],
            message: 'block_1000 笔迹必须提供 anchorBlockId。',
          });
        }
        if (stroke.anchorBlockId !== undefined && stroke.unit !== 'block_1000') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['unit'],
            message: 'anchorBlockId 只能用于 block_1000 笔迹。',
          });
        }
      }),
    )
    .optional(),
});

export const TutorExplainRequestSchema = z.object({
  attemptId: z.string().min(1),
  itemId: z.string().min(1),
  requestId: z.string().min(4).max(128),
  depth: ExplanationDepthSchema.optional(),
  action: z.enum(['explain', 'follow_up']).default('explain'),
  userMessage: z.string().max(1000).optional(),
});

export const VocabSaveRequestSchema = z.object({
  word: z.string().min(1).max(100),
  lemma: z.string().min(1).max(100).optional(),
  senseKey: z.string().min(1).max(120).optional(),
  meaningZh: z.string().min(1).max(300).optional(),
  phonetic: z.string().max(100).optional(),
  pos: z.string().max(40).optional(),
  sentence: z.string().min(1).max(1000),
  paperId: z.string().min(1),
  itemId: z.string().min(1),
  audioTimeMs: z.number().int().nonnegative().nullable().optional(),
});

export const CreateImportRequestSchema = z.object({
  paperId: z.string().min(1),
  examYear: z.number().int(),
  actualExamDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sourceType: z.enum(['original_paper', 'merged_paper', 'answer_sheet', 'listening_audio', 'subtitle']),
  sourceUrlOrPath: z.string().min(1),
  sourceHash: z.string().min(8),
  notes: z.string().max(500).optional(),
});

export const PatchMaterialTranscriptSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  sourceLocator: z.string().min(1).optional(),
  transcriptRef: z.string().min(1).optional(),
  contentJson: z.record(z.string(), z.unknown()).optional(),
  reviewState: ReviewStateSchema.optional(),
  editor: z.string().min(1).default('reviewer'),
  reason: z.string().min(1).max(500),
});

export const ActualExamDateByPaper: Record<string, string> = {
  'CET4-2025-06': '2025-06-14',
  'CET4-2025-12': '2025-12-13',
  'CET6-2025-06': '2025-06-14',
  'CET6-2025-12': '2025-12-13',
  'NETEM1-2025': '2024-12-21',
  'NETEM2-2025': '2024-12-21',
};

export function resolveActualExamDate(paper: { exam: ExamKind; exam_year: number; month: number | null }): string {
  if (paper.exam === 'NETEM1' || paper.exam === 'NETEM2') {
    return ActualExamDateByPaper[`${paper.exam}-${paper.exam_year}`] ?? `${paper.exam_year - 1}-12-21`;
  }
  const mm = String(paper.month ?? 6).padStart(2, '0');
  return ActualExamDateByPaper[`${paper.exam}-${paper.exam_year}-${mm}`] ?? `${paper.exam_year}-${mm}-15`;
}

export function computePaperOrder(exam: ExamKind, itemId: string, printedNo: number | null): number {
  if (exam === 'CET4' || exam === 'CET6') {
    if (itemId.endsWith('-0W')) return 1;
    if (itemId.endsWith('-0T')) return 57;
    if (printedNo !== null) return printedNo + 1;
  }
  return printedNo ?? 999;
}
