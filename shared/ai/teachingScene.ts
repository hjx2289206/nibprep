import { z } from 'zod';
import {
  PAGE_ACTIONS,
  PAGE_ACTION_ARGS_SCHEMAS,
  type PageActionId,
} from './pageActions.js';

const optionKeySchema = z.string().regex(/^[A-D]$/, 'optionKey 必须是 A-D');

export const SemanticAnchorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('paragraph'), paragraphId: z.string().min(1).max(160) }),
  z.object({ kind: z.literal('sentence'), sentenceId: z.string().min(1).max(200) }),
  z.object({
    kind: z.literal('text_span'),
    sentenceId: z.string().min(1).max(200).optional(),
    quote: z.string().min(1).max(400),
  }),
  z.object({ kind: z.literal('option'), itemId: z.string().min(1).max(160), optionKey: optionKeySchema }),
  z.object({
    kind: z.literal('option_span'),
    itemId: z.string().min(1).max(160),
    optionKey: optionKeySchema,
    quote: z.string().min(1).max(400),
  }),
  z.object({ kind: z.literal('cue'), cueId: z.string().min(1).max(160) }),
  z.object({
    kind: z.literal('ink_box'),
    pageNo: z.number().int().min(1).max(20),
    unit: z.enum(['line_100', 'block_1000']),
    x: z.number().finite(),
    y: z.number().finite(),
    w: z.number().finite().positive(),
    h: z.number().finite().positive(),
  }),
]);

export const TeachingOverlaySchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('highlight_sentence'),
    anchor: SemanticAnchorSchema,
    tone: z.enum(['warm_evidence', 'ai_focus']).optional(),
  }),
  z.object({
    op: z.literal('underline_span'),
    anchor: SemanticAnchorSchema,
    label: z.string().max(80).optional(),
  }),
  z.object({
    op: z.literal('circle_span'),
    anchor: SemanticAnchorSchema,
    label: z.string().max(80).optional(),
  }),
  z.object({
    op: z.literal('ai_span'),
    anchor: SemanticAnchorSchema,
    quote: z.string().min(1).max(400),
    tag: z.string().max(80).optional(),
  }),
  z.object({
    op: z.literal('connect_arrow'),
    from: SemanticAnchorSchema,
    to: SemanticAnchorSchema,
    style: z.enum(['solid', 'dashed']).optional(),
    label: z.string().max(80).optional(),
  }),
  z.object({
    op: z.literal('audio_cue_mark'),
    cueId: z.string().min(1).max(160),
    phenomenon: z.string().max(120).optional(),
  }),
]);

export const TeachingCardSchema = z.object({
  type: z.enum([
    'evidence_contrast',
    'paraphrase_contrast',
    'vocab_matrix',
    'mini_drill',
    'audio_loop',
    'writing_diff',
    'skill_trend',
    'study_plan_draft',
  ]),
  props: z.record(z.string(), z.unknown()),
});

export const CrossPageFallbackSchema = z.object({
  pinItemId: z.string().min(1).max(160),
  highlightOptionKey: optionKeySchema.optional(),
  circleQuote: z.string().max(400).optional(),
  badge: z.string().max(80).optional(),
  relationHint: z.string().max(200).optional(),
});

/** v1.1: step-level page actions, explicit wait-for-user and completion event metadata. */
export const TeachingScenePageActionSchema = z.object({
  action: z.enum([
    PAGE_ACTIONS.APPLY_SCENE,
    PAGE_ACTIONS.CLEAR_SCENE,
    PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
    PAGE_ACTIONS.AUDIO_SET_RATE,
  ]),
  mode: z.enum(['sync_ack', 'async_fire']),
  args: z.record(z.string(), z.unknown()).default({}),
});

export const TeachingSceneWaitForUserSchema = z.object({
  kind: z.enum(['click_next', 'select_option', 'check_dictation']),
  promptLabel: z.string().trim().min(1).max(120),
});

export const TeachingSceneOnCompleteEventSchema = z.object({
  domain: z.enum(['reading', 'listening', 'writing']),
  eventType: z.string().trim().min(1).max(120),
});

export const TeachingSceneStepSchema = z.object({
  stepNo: z.number().int().min(1).max(20),
  title: z.string().min(1).max(120),
  narration: z.string().min(1).max(1600),
  focusAnchor: SemanticAnchorSchema.optional(),
  overlays: z.array(TeachingOverlaySchema).max(4).default([]),
  card: TeachingCardSchema.optional(),
  crossPageFallback: CrossPageFallbackSchema.optional(),
  // ---- v1.1 additions (backward compatible with v1.0) ----
  pageActions: z.array(TeachingScenePageActionSchema).max(4).optional(),
  waitForUser: TeachingSceneWaitForUserSchema.optional(),
  onCompleteEvent: TeachingSceneOnCompleteEventSchema.optional(),
});

export const TeachingSceneSchema = z
  .object({
    sceneId: z.string().min(1).max(120),
    version: z.enum(['1.0', '1.1']).default('1.0'),
    target: z.object({
      paperId: z.string().min(1).max(160),
      materialId: z.string().min(1).max(160).optional(),
      itemId: z.string().min(1).max(160).optional(),
      segmentId: z.string().min(1).max(160).optional(),
    }),
    steps: z.array(TeachingSceneStepSchema).min(1).max(8),
  })
  .superRefine((scene, ctx) => {
    const seen = new Set<number>();
    scene.steps.forEach((step, index) => {
      if (seen.has(step.stepNo)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['steps', index, 'stepNo'],
          message: `stepNo 重复：${step.stepNo}`,
        });
      }
      seen.add(step.stepNo);
      for (const [actionIndex, pageAction] of (step.pageActions ?? []).entries()) {
        if (pageAction.mode === 'sync_ack' && pageAction.action === PAGE_ACTIONS.APPLY_SCENE) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['steps', index, 'pageActions', actionIndex, 'action'],
            message: 'paper.apply_scene 由场景本身下发，不要在 pageActions 重复声明',
          });
          continue;
        }
        const argsSchema = PAGE_ACTION_ARGS_SCHEMAS[pageAction.action as PageActionId];
        if (!argsSchema) continue;
        const parsedArgs = argsSchema.safeParse(pageAction.args ?? {});
        if (!parsedArgs.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['steps', index, 'pageActions', actionIndex, 'args'],
            message: `页面动作参数不合法：${pageAction.action}`,
          });
        }
      }
    });
  });

export type SemanticAnchor = z.infer<typeof SemanticAnchorSchema>;
export type TeachingOverlay = z.infer<typeof TeachingOverlaySchema>;
export type TeachingSceneStep = z.infer<typeof TeachingSceneStepSchema>;
export type TeachingScenePageAction = z.infer<typeof TeachingScenePageActionSchema>;
export type TeachingSceneWaitForUser = z.infer<typeof TeachingSceneWaitForUserSchema>;
export type TeachingSceneOnCompleteEvent = z.infer<typeof TeachingSceneOnCompleteEventSchema>;
export type TeachingScene = z.infer<typeof TeachingSceneSchema>;

function collectAnchorItemIds(anchor: SemanticAnchor, out: Set<string>): void {
  if (anchor.kind === 'option' || anchor.kind === 'option_span') out.add(anchor.itemId);
}

/** Pure helper shared by server validation and runner bookkeeping. */
export function collectSceneTargetedItemIds(scene: TeachingScene): string[] {
  const ids = new Set<string>();
  if (scene.target.itemId) ids.add(scene.target.itemId);
  for (const step of scene.steps) {
    if (step.focusAnchor) collectAnchorItemIds(step.focusAnchor, ids);
    for (const overlay of step.overlays) {
      if (overlay.op === 'connect_arrow') {
        collectAnchorItemIds(overlay.from, ids);
        collectAnchorItemIds(overlay.to, ids);
      } else if (overlay.op !== 'audio_cue_mark') {
        collectAnchorItemIds(overlay.anchor, ids);
      }
    }
  }
  return [...ids];
}
