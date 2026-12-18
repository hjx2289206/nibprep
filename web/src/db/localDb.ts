import Dexie, { type Table } from 'dexie';
import type { PaperStroke } from '@shared/paperInk';
import type {
  AssistanceContext,
  EpistemicState,
  LearningDomain,
  LearningEventRefs,
} from '@shared/learning/events';

export interface LocalInkRecord {
  strokeId: string;
  attemptId: string;
  anchorType: 'writing_page' | 'reading_range';
  anchorId: string;
  tool: 'pen' | 'highlighter' | 'eraser';
  color: string;
  width?: number;
  points: unknown;
  synced: boolean;
  updatedAt: number;
}

export interface LocalExamPendingSave {
  id: string; // `${attemptId}:${itemId}`
  attemptId: string;
  card: 'card1' | 'card2';
  itemId: string;
  answerValue?: string;
  textDraft?: string;
  ink?: PaperStroke[];
  clientEditedAtMs: number;
  /** Stable idempotency key for offline replay; absent on legacy drafts. */
  clientActionId?: string;
  updatedAt: number;
}

export interface LocalLearningEventRecord {
  eventId: string;
  schemaVersion: '2.0';
  deviceId: string;
  clientSessionId?: string;
  correlationId?: string;
  domain: LearningDomain;
  eventType: string;
  epistemicState: EpistemicState;
  occurredAtMs: number;
  refs: LearningEventRefs;
  assistanceContext?: AssistanceContext;
  payload: Record<string, unknown>;
  /** Local queue bookkeeping only; never sent to the server. */
  queuedAtMs: number;
  /** Account scope for cross-account isolation; never sent to the server. */
  ownerUserId: string;
  /** Server state generation at enqueue time; older generations never upload. */
  generation: number;
}

export interface LocalLearningKvRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

class InkPrepLocalDb extends Dexie {
  inkStrokes!: Table<LocalInkRecord, string>;
  examPendingSaves!: Table<LocalExamPendingSave, string>;
  learningEventQueue!: Table<LocalLearningEventRecord, string>;
  learningKv!: Table<LocalLearningKvRecord, string>;

  constructor() {
    super('inkprep_local_v1');
    this.version(1).stores({
      inkStrokes: 'strokeId, [attemptId+anchorId], attemptId, synced',
    });
    this.version(2).stores({
      inkStrokes: 'strokeId, [attemptId+anchorId], attemptId, synced',
      examPendingSaves: 'id, attemptId, itemId',
    });
    this.version(3).stores({
      inkStrokes: 'strokeId, [attemptId+anchorId], attemptId, synced',
      examPendingSaves: 'id, attemptId, itemId',
      learningEventQueue: 'eventId, queuedAtMs, occurredAtMs, domain, eventType',
      learningKv: 'key',
    });
    this.version(4).stores({
      inkStrokes: 'strokeId, [attemptId+anchorId], attemptId, synced',
      examPendingSaves: 'id, attemptId, itemId',
      learningEventQueue: 'eventId, ownerUserId, generation, queuedAtMs, occurredAtMs, domain, eventType',
      learningKv: 'key',
    });
  }
}

export const localDb = new InkPrepLocalDb();
