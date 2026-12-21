import { z } from 'zod';
import {
  CLIENT_ACTION_CLIENT_STATUSES,
  PAGE_ACTIONS,
  type PageActionId,
} from './pageActionConstants.js';

export {
  CLIENT_ACTION_CLIENT_STATUSES,
  CLIENT_ACTION_STATUSES,
  PAGE_ACTIONS,
  PAGE_ACTION_IDS,
  PAGE_ACTION_LABELS,
  PAGE_ACTIONS_REQUIRING_ACK,
  pageActionRequiresAck,
  type ClientActionClientStatus,
  type ClientActionStatus,
  type PageActionAck,
  type PageActionId,
} from './pageActionConstants.js';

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

export const ClientActionAckSchema = z.object({
  actionId: z.string().min(1).max(160),
  clientSessionId: z.string().min(1).max(120).optional(),
  routeEpoch: z.number().int().nonnegative(),
  status: z.enum(CLIENT_ACTION_CLIENT_STATUSES),
  reason: z.string().max(120).optional(),
  renderMode: z.string().max(80).optional(),
  deferredByStylus: z.boolean().optional(),
});
