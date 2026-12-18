import { z } from 'zod';

/**
 * Front/back single source of truth for page actions driven by the tutor runtime.
 * Stored inside the `action` field of `client_action_dispatched` / `client-ack`.
 */
export const PAGE_ACTIONS = {
  APPLY_SCENE: 'paper.apply_scene',
  CLEAR_SCENE: 'paper.clear_scene',
  AUDIO_PLAY_CUE_LOOP: 'audio.play_cue_loop',
  AUDIO_SET_RATE: 'audio.set_rate',
} as const;

export type PageActionId = (typeof PAGE_ACTIONS)[keyof typeof PAGE_ACTIONS];

export const PAGE_ACTION_IDS = Object.values(PAGE_ACTIONS) as PageActionId[];

export const PAGE_ACTION_LABELS: Record<PageActionId, string> = {
  [PAGE_ACTIONS.APPLY_SCENE]: '应用卷面讲解标注',
  [PAGE_ACTIONS.CLEAR_SCENE]: '清除卷面讲解标注',
  [PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP]: '定位并循环原音句',
  [PAGE_ACTIONS.AUDIO_SET_RATE]: '调整原音播放速度',
};

/** Every action with a visible side effect must be acknowledged by the target page. */
export const PAGE_ACTIONS_REQUIRING_ACK: readonly PageActionId[] = [
  PAGE_ACTIONS.APPLY_SCENE,
  PAGE_ACTIONS.CLEAR_SCENE,
  PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
  PAGE_ACTIONS.AUDIO_SET_RATE,
];

export function pageActionRequiresAck(action: PageActionId): boolean {
  return PAGE_ACTIONS_REQUIRING_ACK.includes(action);
}

export const AudioPlayCueLoopArgsSchema = z.object({
  segmentId: z.string().max(160).optional(),
  cueId: z.string().min(1).max(160),
  startMs: z.number().int().nonnegative().optional(),
  endMs: z.number().int().nonnegative().optional(),
  rate: z.number().min(0.5).max(1.25).optional(),
});

export const AudioSetRateArgsSchema = z.object({ rate: z.number().min(0.5).max(1.25) });

export const ApplySceneArgsSchema = z.object({
  sceneId: z.string().min(1).max(120).optional(),
  scene: z.record(z.string(), z.unknown()).optional(),
});

export const ClearSceneArgsSchema = z.object({});

export const PAGE_ACTION_ARGS_SCHEMAS: Record<PageActionId, z.ZodTypeAny> = {
  [PAGE_ACTIONS.APPLY_SCENE]: ApplySceneArgsSchema,
  [PAGE_ACTIONS.CLEAR_SCENE]: ClearSceneArgsSchema,
  [PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP]: AudioPlayCueLoopArgsSchema,
  [PAGE_ACTIONS.AUDIO_SET_RATE]: AudioSetRateArgsSchema,
};

/**
 * Unified client action acknowledgement contract.
 * - applied: page executed the action
 * - deferred: page accepted but delayed it (e.g. stylus writing); NOT a success
 * - stale_route: target page/session/epoch no longer current
 * - rejected: page refused (e.g. AUTOPLAY_BLOCKED) with a machine-readable reason
 * - failed: execution failed
 * - timeout: server-side synthesized when no acknowledgement arrived in time
 */
export const CLIENT_ACTION_CLIENT_STATUSES = [
  'applied',
  'deferred',
  'stale_route',
  'rejected',
  'failed',
] as const;

export const CLIENT_ACTION_STATUSES = [...CLIENT_ACTION_CLIENT_STATUSES, 'timeout'] as const;

export type ClientActionClientStatus = (typeof CLIENT_ACTION_CLIENT_STATUSES)[number];
export type ClientActionStatus = (typeof CLIENT_ACTION_STATUSES)[number];

export interface PageActionAck {
  actionId: string;
  clientSessionId?: string;
  routeEpoch: number;
  status: ClientActionClientStatus;
  reason?: string;
  renderMode?: string;
  deferredByStylus?: boolean;
}

export const ClientActionAckSchema = z.object({
  actionId: z.string().min(1).max(160),
  clientSessionId: z.string().min(1).max(120).optional(),
  routeEpoch: z.number().int().nonnegative(),
  status: z.enum(CLIENT_ACTION_CLIENT_STATUSES),
  reason: z.string().max(120).optional(),
  renderMode: z.string().max(80).optional(),
  deferredByStylus: z.boolean().optional(),
});
