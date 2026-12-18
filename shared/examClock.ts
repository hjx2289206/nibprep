import type { ExamKind } from './questionTypes.js';

export type ExamPhase =
  | 'PRE_CHECK'
  | 'WRITING'
  | 'LISTENING'
  | 'LISTENING_BUFFER'
  | 'COLLECT_CARD_1'
  | 'READING_TRANSLATION'
  | 'FREE_EXAM'
  | 'FINISHED';

export interface ExamClockState {
  phase: ExamPhase;
  elapsedMs: number;
  phaseRemainingMs: number;
  totalRemainingMs: number;
  canEditCard1: boolean;
  canEditCard2: boolean;
  canViewWriting: boolean;
  canViewListening: boolean;
  canViewReadingTranslation: boolean;
  canAnnotate: boolean;
  shouldPlayFullTrack: boolean;
  expectedAudioOffsetMs: number;
  isLocked: boolean;
  displayClock: string;
}

interface CetTimeline {
  baseHour: number;
  preCheckEndMin: number;
  writingEndMin: number;
  listeningNominalMin: number;
  collectCard1EndMin: number;
  examEndMin: number;
}

const CET_TIMELINES: Record<'CET4' | 'CET6', CetTimeline> = {
  CET4: {
    baseHour: 9,
    preCheckEndMin: 10, // 09:00-09:10
    writingEndMin: 40, // 09:10-09:40
    listeningNominalMin: 25, // 09:40-10:05 (fallback only when no real duration)
    collectCard1EndMin: 70, // 10:10
    examEndMin: 140, // 11:20
  },
  CET6: {
    baseHour: 15,
    preCheckEndMin: 10, // 15:00-15:10
    writingEndMin: 40, // 15:10-15:40
    listeningNominalMin: 30, // 15:40-16:10
    collectCard1EndMin: 75, // 16:15
    examEndMin: 145, // 17:25
  },
};

export const EXAM_LISTENING_BUFFER_MS = 20_000;
export const CET4_ABNORMAL_COLLECT_MS = 5 * 60_000;
export const CET4_READING_DURATION_MS = 70 * 60_000;
export const CET4_NOMINAL_LISTENING_MS = 25 * 60_000;
export const CET6_NOMINAL_LISTENING_MS = 30 * 60_000;

function formatClock(baseHour: number, elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  const hh = baseHour + Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** Real full-track listening duration, falling back to legacy callers / nominal timing. */
export function resolveListeningDurationMs(
  exam: ExamKind,
  listeningDurationMs?: number,
  legacyStopMs?: number,
): number {
  const nominal = exam === 'CET6' ? CET6_NOMINAL_LISTENING_MS : CET4_NOMINAL_LISTENING_MS;
  for (const candidate of [listeningDurationMs, legacyStopMs]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return Math.round(candidate);
    }
  }
  return nominal;
}

export interface Cet4TimelineMs {
  preCheckEndMs: number;
  writingEndMs: number;
  listeningEndMs: number;
  bufferEndMs: number;
  collectCard1EndMs: number;
  examEndMs: number;
  listeningDurationMs: number;
}

/**
 * CET4 stage boundaries. Normal audio keeps COLLECT_CARD_1 open until 10:10 (70m);
 * abnormally long audio still gets a 20s LISTENING_BUFFER, a non-empty COLLECT_CARD_1
 * (5m) and a full 70m READING_TRANSLATION window, extending the exam accordingly.
 */
export function getCet4TimelineMs(listeningDurationMs?: number): Cet4TimelineMs {
  const tl = CET_TIMELINES.CET4;
  const preCheckEndMs = tl.preCheckEndMin * 60_000;
  const writingEndMs = tl.writingEndMin * 60_000;
  const duration = resolveListeningDurationMs('CET4', listeningDurationMs);
  const listeningEndMs = writingEndMs + duration;
  const bufferEndMs = listeningEndMs + EXAM_LISTENING_BUFFER_MS;
  const nominalCollectEndMs = tl.collectCard1EndMin * 60_000;
  const collectCard1EndMs =
    bufferEndMs < nominalCollectEndMs
      ? nominalCollectEndMs
      : bufferEndMs + CET4_ABNORMAL_COLLECT_MS;
  const examEndMs = collectCard1EndMs + CET4_READING_DURATION_MS;
  return {
    preCheckEndMs,
    writingEndMs,
    listeningEndMs,
    bufferEndMs,
    collectCard1EndMs,
    examEndMs,
    listeningDurationMs: duration,
  };
}

export function getExamTotalDurationMsForClock(
  exam: ExamKind,
  listeningDurationMs?: number,
): number {
  if (exam === 'CET4') return getCet4TimelineMs(listeningDurationMs).examEndMs;
  if (exam === 'CET6') return 145 * 60_000;
  return 180 * 60_000;
}

export function evaluateExamClock(params: {
  exam: ExamKind;
  startedAtMs: number;
  nowMs: number;
  timeScale?: number;
  actualListeningStopMs?: number;
  /** Actual full-track duration. Kept separate from the approved stop-writing point. */
  listeningDurationMs?: number;
  /** Alias for listeningDurationMs used by API payloads/tests. */
  durationMs?: number;
}): ExamClockState {
  const scale = params.timeScale && params.timeScale > 0 ? params.timeScale : 1;
  const elapsedMs = Math.max(0, (params.nowMs - params.startedAtMs) * scale);

  if (params.exam === 'NETEM1' || params.exam === 'NETEM2') {
    const totalMs = 180 * 60_000;
    const finished = elapsedMs >= totalMs;
    return {
      phase: finished ? 'FINISHED' : 'FREE_EXAM',
      elapsedMs,
      phaseRemainingMs: Math.max(0, totalMs - elapsedMs),
      totalRemainingMs: Math.max(0, totalMs - elapsedMs),
      canEditCard1: !finished,
      canEditCard2: !finished,
      canViewWriting: !finished,
      canViewListening: false,
      canViewReadingTranslation: !finished,
      canAnnotate: !finished,
      shouldPlayFullTrack: false,
      expectedAudioOffsetMs: 0,
      isLocked: finished,
      displayClock: formatClock(14, elapsedMs),
    };
  }

  const tl = CET_TIMELINES[params.exam];
  const preCheckEndMs = tl.preCheckEndMin * 60_000;
  const writingEndMs = tl.writingEndMin * 60_000;
  const legacyTiming = params.listeningDurationMs ?? params.durationMs ?? params.actualListeningStopMs;
  const listeningDurationMs = resolveListeningDurationMs(params.exam, legacyTiming);
  const displayClock = formatClock(tl.baseHour, elapsedMs);

  if (params.exam === 'CET4') {
    const timeline = getCet4TimelineMs(listeningDurationMs);
    const totalRemainingMs = Math.max(0, timeline.examEndMs - elapsedMs);
    const expectedAudioOffsetMs = listeningDurationMs;

    if (elapsedMs < timeline.preCheckEndMs) {
      return {
        phase: 'PRE_CHECK',
        elapsedMs,
        phaseRemainingMs: timeline.preCheckEndMs - elapsedMs,
        totalRemainingMs,
        canEditCard1: false,
        canEditCard2: false,
        canViewWriting: true,
        canViewListening: false,
        canViewReadingTranslation: false,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        expectedAudioOffsetMs: 0,
        isLocked: true,
        displayClock,
      };
    }

    if (elapsedMs < timeline.writingEndMs) {
      return {
        phase: 'WRITING',
        elapsedMs,
        phaseRemainingMs: timeline.writingEndMs - elapsedMs,
        totalRemainingMs,
        canEditCard1: true,
        canEditCard2: false,
        canViewWriting: true,
        canViewListening: false,
        canViewReadingTranslation: false,
        canAnnotate: true,
        shouldPlayFullTrack: false,
        expectedAudioOffsetMs: 0,
        isLocked: false,
        displayClock,
      };
    }

    if (elapsedMs < timeline.listeningEndMs) {
      return {
        phase: 'LISTENING',
        elapsedMs,
        phaseRemainingMs: timeline.listeningEndMs - elapsedMs,
        totalRemainingMs,
        canEditCard1: true,
        canEditCard2: false,
        canViewWriting: false,
        canViewListening: true,
        canViewReadingTranslation: false,
        canAnnotate: true,
        shouldPlayFullTrack: true,
        expectedAudioOffsetMs: elapsedMs - writingEndMs,
        isLocked: false,
        displayClock,
      };
    }

    if (elapsedMs < timeline.bufferEndMs) {
      return {
        phase: 'LISTENING_BUFFER',
        elapsedMs,
        phaseRemainingMs: timeline.bufferEndMs - elapsedMs,
        totalRemainingMs,
        canEditCard1: false,
        canEditCard2: false,
        canViewWriting: false,
        canViewListening: true,
        canViewReadingTranslation: false,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        expectedAudioOffsetMs,
        isLocked: true,
        displayClock,
      };
    }

    if (elapsedMs < timeline.collectCard1EndMs) {
      return {
        phase: 'COLLECT_CARD_1',
        elapsedMs,
        phaseRemainingMs: timeline.collectCard1EndMs - elapsedMs,
        totalRemainingMs,
        canEditCard1: false,
        canEditCard2: false,
        canViewWriting: false,
        canViewListening: false,
        canViewReadingTranslation: true,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        expectedAudioOffsetMs,
        isLocked: true,
        displayClock,
      };
    }

    if (elapsedMs < timeline.examEndMs) {
      return {
        phase: 'READING_TRANSLATION',
        elapsedMs,
        phaseRemainingMs: timeline.examEndMs - elapsedMs,
        totalRemainingMs,
        canEditCard1: false,
        canEditCard2: true,
        canViewWriting: false,
        canViewListening: false,
        canViewReadingTranslation: true,
        canAnnotate: true,
        shouldPlayFullTrack: false,
        expectedAudioOffsetMs,
        isLocked: false,
        displayClock,
      };
    }

    return {
      phase: 'FINISHED',
      elapsedMs,
      phaseRemainingMs: 0,
      totalRemainingMs: 0,
      canEditCard1: false,
      canEditCard2: false,
      canViewWriting: false,
      canViewListening: false,
      canViewReadingTranslation: false,
      canAnnotate: false,
      shouldPlayFullTrack: false,
      expectedAudioOffsetMs,
      isLocked: true,
      displayClock,
    };
  }

  // CET6 keeps the pre-existing schedule (paused scope, compatibility path).
  const listeningEndMs = writingEndMs + listeningDurationMs;
  const collectCard1EndMs = Math.max(tl.collectCard1EndMin * 60_000, listeningEndMs);
  const examEndMs = tl.examEndMin * 60_000;
  const totalRemainingMs = Math.max(0, examEndMs - elapsedMs);

  if (elapsedMs < preCheckEndMs) {
    return {
      phase: 'PRE_CHECK',
      elapsedMs,
      phaseRemainingMs: preCheckEndMs - elapsedMs,
      totalRemainingMs,
      canEditCard1: false,
      canEditCard2: false,
      canViewWriting: false,
      canViewListening: false,
      canViewReadingTranslation: false,
      canAnnotate: false,
      shouldPlayFullTrack: false,
      expectedAudioOffsetMs: 0,
      isLocked: true,
      displayClock,
    };
  }

  if (elapsedMs < writingEndMs) {
    return {
      phase: 'WRITING',
      elapsedMs,
      phaseRemainingMs: writingEndMs - elapsedMs,
      totalRemainingMs,
      canEditCard1: true,
      canEditCard2: false,
      canViewWriting: true,
      canViewListening: false,
      canViewReadingTranslation: false,
      canAnnotate: true,
      shouldPlayFullTrack: false,
      expectedAudioOffsetMs: 0,
      isLocked: false,
      displayClock,
    };
  }

  if (elapsedMs < listeningEndMs) {
    return {
      phase: 'LISTENING',
      elapsedMs,
      phaseRemainingMs: listeningEndMs - elapsedMs,
      totalRemainingMs,
      canEditCard1: true,
      canEditCard2: false,
      canViewWriting: false,
      canViewListening: true,
      canViewReadingTranslation: false,
      canAnnotate: true,
      shouldPlayFullTrack: true,
      expectedAudioOffsetMs: elapsedMs - writingEndMs,
      isLocked: false,
      displayClock,
    };
  }

  if (elapsedMs < collectCard1EndMs) {
    return {
      phase: 'COLLECT_CARD_1',
      elapsedMs,
      phaseRemainingMs: collectCard1EndMs - elapsedMs,
      totalRemainingMs,
      canEditCard1: false,
      canEditCard2: false,
      canViewWriting: false,
      canViewListening: false,
      canViewReadingTranslation: false,
      canAnnotate: false,
      shouldPlayFullTrack: false,
      expectedAudioOffsetMs: listeningDurationMs,
      isLocked: true,
      displayClock,
    };
  }

  if (elapsedMs < examEndMs) {
    return {
      phase: 'READING_TRANSLATION',
      elapsedMs,
      phaseRemainingMs: examEndMs - elapsedMs,
      totalRemainingMs,
      canEditCard1: false,
      canEditCard2: true,
      canViewWriting: false,
      canViewListening: false,
      canViewReadingTranslation: true,
      canAnnotate: true,
      shouldPlayFullTrack: false,
      expectedAudioOffsetMs: listeningDurationMs,
      isLocked: false,
      displayClock,
    };
  }

  return {
    phase: 'FINISHED',
    elapsedMs,
    phaseRemainingMs: 0,
    totalRemainingMs: 0,
    canEditCard1: false,
    canEditCard2: false,
    canViewWriting: false,
    canViewListening: false,
    canViewReadingTranslation: false,
    canAnnotate: false,
    shouldPlayFullTrack: false,
    expectedAudioOffsetMs: listeningDurationMs,
    isLocked: true,
    displayClock,
  };
}
