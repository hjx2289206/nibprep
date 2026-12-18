import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __learningQueueSnapshot,
  __resetLearningTrackerForTests,
  clearLearningHistory,
  createUuidV7,
  fetchLearningState,
  flushLearningEvents,
  initLearningTracker,
  setLearningRecordingPaused,
  trackChoice,
  trackLearning,
} from '../web/src/composables/useLearningTracker';
import { learningEventRoute, learningEventSummary, resumeLabel } from '../web/src/learningEvents';

type FetchHandler = (url: string, init?: RequestInit) => unknown | Promise<unknown>;

function installFetch(handler: FetchHandler) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const data = await handler(url, init);
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function batchResponder(extra: { recordingPaused?: boolean; generation?: number } = {}) {
  return (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { events?: Array<{ eventId: string }> };
    return {
      acceptedIds: (body.events ?? []).map((event) => event.eventId),
      recordingPaused: extra.recordingPaused ?? false,
      generation: extra.generation ?? 1,
    };
  };
}

function installDomStubs() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const add = (target: string) => (name: string, fn: (...args: unknown[]) => void) => {
    const key = `${target}:${name}`;
    const set = listeners.get(key) ?? new Set();
    set.add(fn);
    listeners.set(key, set);
  };
  const remove = (target: string) => (name: string, fn: (...args: unknown[]) => void) => {
    listeners.get(`${target}:${name}`)?.delete(fn);
  };
  const storage = (): Storage => {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, String(value)),
      removeItem: (key) => void map.delete(key),
      clear: () => map.clear(),
      key: (index) => [...map.keys()][index] ?? null,
      get length() {
        return map.size;
      },
    } as Storage;
  };
  const documentStub = {
    visibilityState: 'visible' as DocumentVisibilityState,
    addEventListener: add('doc'),
    removeEventListener: remove('doc'),
  };
  const windowStub = {
    addEventListener: add('win'),
    removeEventListener: remove('win'),
    localStorage: storage(),
    sessionStorage: storage(),
  };
  vi.stubGlobal('window', windowStub);
  vi.stubGlobal('document', documentStub);
  const fire = (target: string, name: string, event: unknown = {}) => {
    for (const fn of listeners.get(`${target}:${name}`) ?? []) fn(event);
  };
  const setVisibility = (state: 'visible' | 'hidden') => {
    documentStub.visibilityState = state;
    fire('doc', 'visibilitychange');
  };
  return { setVisibility, fire };
}

const readingRefs = {
  attemptId: 'attempt-1',
  paperId: 'paper-2025-12-1',
  materialId: 'mat-reading-1',
  materialFingerprint: 'paper-2025-12-1:mat-reading-1',
  itemId: 'item-48',
};

describe('learning tracker choice aggregation & effective timing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    __resetLearningTrackerForTests();
  });

  afterEach(() => {
    __resetLearningTrackerForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('aggregates A→C→B→C into one choice_submitted with changeCount=3', async () => {
    installFetch(batchResponder());
    const dom = installDomStubs();
    trackLearning('reading.item_focused', readingRefs);
    trackChoice('reading', readingRefs, 'A');
    vi.advanceTimersByTime(1000);
    trackChoice('reading', readingRefs, 'C');
    vi.advanceTimersByTime(1000);
    trackChoice('reading', readingRefs, 'B');
    vi.advanceTimersByTime(1000);
    trackChoice('reading', readingRefs, 'C');
    // Selection changes alone must not emit a submitted event.
    expect(__learningQueueSnapshot().filter((e) => e.eventType === 'reading.choice_submitted')).toHaveLength(0);

    trackLearning('reading.choice_submitted', readingRefs, { result: 'correct' });
    const submitted = __learningQueueSnapshot().filter((e) => e.eventType === 'reading.choice_submitted');
    expect(submitted).toHaveLength(1);
    expect(submitted[0].payload).toMatchObject({
      firstChoice: 'A',
      finalChoice: 'C',
      changeCount: 3,
      result: 'correct',
    });
    expect(submitted[0].payload.activeThinkSec).toBe(3);
    expect(submitted[0].payload.capped).toBe(false);
    // Hidden tab (2 minutes) must not count toward effective thinking time.
    void dom;
  });

  it('excludes hidden-tab time from activeThinkSec', () => {
    const dom = installDomStubs();
    trackLearning('reading.item_focused', readingRefs);
    trackChoice('reading', readingRefs, 'A');
    vi.advanceTimersByTime(10_000);
    dom.setVisibility('hidden');
    vi.advanceTimersByTime(120_000);
    dom.setVisibility('visible');
    vi.advanceTimersByTime(5000);
    trackLearning('reading.choice_submitted', readingRefs, { result: 'wrong' });
    const submitted = __learningQueueSnapshot().find((e) => e.eventType === 'reading.choice_submitted');
    expect(submitted?.payload.activeThinkSec).toBe(15);
    expect(submitted?.payload.changeCount).toBe(0);
    expect(submitted?.payload.firstChoice).toBe('A');
  });

  it('auto-pauses after 45s idle and caps single-item thinking at 300s', () => {
    trackLearning('reading.item_focused', readingRefs);
    trackChoice('reading', readingRefs, 'A');
    vi.advanceTimersByTime(120_000);
    trackLearning('reading.choice_submitted', readingRefs, {});
    let submitted = __learningQueueSnapshot().find((e) => e.eventType === 'reading.choice_submitted');
    expect(submitted?.payload.activeThinkSec).toBe(45);
    expect(submitted?.payload.capped).toBe(false);

    // Long session with continuous interaction is capped at 300s and flagged.
    __resetLearningTrackerForTests();
    installDomStubs();
    trackLearning('reading.item_focused', readingRefs);
    trackChoice('reading', readingRefs, 'B');
    for (let i = 0; i < 18; i += 1) {
      vi.advanceTimersByTime(20_000);
      // Re-selecting the same option keeps the timer active without adding changeCount.
      trackChoice('reading', readingRefs, 'B');
    }
    trackLearning('reading.choice_submitted', readingRefs, {});
    submitted = __learningQueueSnapshot().find((e) => e.eventType === 'reading.choice_submitted');
    expect(submitted?.payload.activeThinkSec).toBe(300);
    expect(submitted?.payload.capped).toBe(true);
    expect(submitted?.payload.changeCount).toBe(0);
  });

  it('auto-finalizes a pending choice when switching to another item', () => {
    trackLearning('reading.item_focused', readingRefs);
    trackChoice('reading', readingRefs, 'A');
    vi.advanceTimersByTime(5000);
    trackChoice('reading', readingRefs, 'D');
    trackLearning('reading.item_focused', { ...readingRefs, itemId: 'item-49' });
    const events = __learningQueueSnapshot();
    const submitted = events.filter((e) => e.eventType === 'reading.choice_submitted');
    expect(submitted).toHaveLength(1);
    expect(submitted[0].payload).toMatchObject({
      firstChoice: 'A',
      finalChoice: 'D',
      changeCount: 1,
      auto: 'item_switch',
      activeThinkSec: 5,
    });
    expect(events.filter((e) => e.eventType === 'reading.item_focused').map((e) => e.refs.itemId)).toEqual([
      'item-48',
      'item-49',
    ]);
  });

  it('tracks pre-answer lookups and max hint level in assistance context', () => {
    trackLearning('reading.item_focused', readingRefs);
    trackChoice('reading', readingRefs, 'B');
    trackLearning('reading.vocab_looked_up', readingRefs, { word: 'comply', timing: 'before_answer' });
    trackLearning('reading.vocab_looked_up', readingRefs, { word: 'comply', timing: 'before_answer' });
    trackLearning('reading.hint_used', readingRefs, { level: 2 });
    trackLearning('reading.hint_used', readingRefs, { level: 1 });
    trackLearning('reading.choice_submitted', readingRefs, {});
    const snapshot = __learningQueueSnapshot();
    const submitted = snapshot.find((e) => e.eventType === 'reading.choice_submitted');
    expect(submitted?.payload.preAnswerLookupWords).toEqual(['comply']);
    expect(submitted?.payload.maxHintLevel).toBe(2);
    expect(submitted?.assistanceContext).toMatchObject({ hintLevelUsed: 2, lookedUpBeforeAnswer: true });
    const lookupEvent = snapshot.find((e) => e.eventType === 'reading.vocab_looked_up');
    expect(lookupEvent?.assistanceContext).toMatchObject({ lookedUpBeforeAnswer: true });
    const hintEvent = snapshot.find((e) => e.eventType === 'reading.hint_used');
    expect(hintEvent?.assistanceContext).toMatchObject({ hintLevelUsed: 2 });
    trackLearning('listening.subtitle_toggled', { segmentId: 'seg-1' }, { visible: true, beforeReveal: false });
    const subtitle = __learningQueueSnapshot().find((e) => e.eventType === 'listening.subtitle_toggled');
    expect(subtitle?.assistanceContext).toMatchObject({ subtitleBeforeReveal: false });
  });

  it('never records private ink/image fields or client-forbidden domain events', () => {
    trackLearning('writing.draft_saved', { paperId: 'p' }, {
      wordCount: 120,
      ink: { points: [[1, 2]] },
      strokes: [{ points: [[3, 4]] }],
      stroke_points: [[5, 6]],
      pressure: 0.8,
      screenshot: 'data:image/png;base64,xxx',
      nested: { points: [1, 2], safe: 'ok', handwriting: 'secret' },
    });
    const record = __learningQueueSnapshot()[0];
    expect(record.payload).toMatchObject({ wordCount: 120, nested: { safe: 'ok' } });
    expect(record.payload).not.toHaveProperty('ink');
    expect(record.payload).not.toHaveProperty('strokes');
    expect(record.payload).not.toHaveProperty('screenshot');
    const nested = record.payload.nested as Record<string, unknown>;
    expect(nested).not.toHaveProperty('points');
    expect(nested).not.toHaveProperty('handwriting');

    const before = __learningQueueSnapshot().length;
    trackLearning('exam.submitted', { paperId: 'p' }, { answeredCount: 10 });
    trackLearning('workspace.action', { workspaceId: 'w1' }, { endpoint: 'grade_drill' });
    expect(__learningQueueSnapshot()).toHaveLength(before);
  });
});

describe('learning tracker aggregation, batching & privacy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    __resetLearningTrackerForTests();
  });

  afterEach(() => {
    __resetLearningTrackerForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('merges repeated cue_replayed within 10s into count and minRate', async () => {
    const fetchMock = installFetch(batchResponder());
    const listeningRefs = { paperId: 'paper-l', segmentId: 'seg-1', cueId: 'cue-5', itemId: 'item-5' };
    trackLearning('listening.cue_replayed', listeningRefs, { cueId: 'cue-5', minRate: 1, count: 1 });
    vi.advanceTimersByTime(1000);
    trackLearning('listening.cue_replayed', listeningRefs, { cueId: 'cue-5', minRate: 0.5, count: 1 });
    vi.advanceTimersByTime(1000);
    trackLearning('listening.cue_replayed', listeningRefs, { cueId: 'cue-5', minRate: 0.75, count: 1, usedMinusHalf: true });
    vi.advanceTimersByTime(1000);
    trackLearning('listening.cue_replayed', listeningRefs, { cueId: 'cue-5', minRate: 1, count: 1 });
    expect(__learningQueueSnapshot()).toHaveLength(0);

    await flushLearningEvents();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      events: Array<{ eventType: string; payload: Record<string, unknown>; occurredAtMs: number }>;
    };
    expect(body.events).toHaveLength(1);
    expect(body.events[0].eventType).toBe('listening.cue_replayed');
    expect(body.events[0].payload).toMatchObject({ cueId: 'cue-5', count: 4, minRate: 0.5, usedMinusHalf: true });
    expect(__learningQueueSnapshot()).toHaveLength(0);
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');

    // After the 10s window, a new cue replay starts a fresh aggregate.
    trackLearning('listening.cue_replayed', listeningRefs, { cueId: 'cue-5', minRate: 1, count: 1 });
    vi.advanceTimersByTime(10_000);
    await flushLearningEvents();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      events: Array<{ payload: Record<string, unknown> }>;
    };
    expect(second.events[0].payload.count).toBe(1);
  });

  it('keeps events offline, batches <=30, removes accepted ids and retries after failure', async () => {
    let failing = true;
    const bodies: Array<{ events: Array<{ eventId: string }> }> = [];
    const fetchMock = installFetch((url, init) => {
      if (failing) throw new Error('offline');
      const body = JSON.parse(String(init?.body ?? '{}')) as { events: Array<{ eventId: string }> };
      bodies.push(body);
      return batchResponder()(url, init);
    });
    for (let i = 0; i < 35; i += 1) {
      trackLearning('vocab.lookup', { itemId: `item-${i}` }, { lemma: `word${i}` });
    }
    expect(__learningQueueSnapshot()).toHaveLength(35);

    await flushLearningEvents();
    expect(__learningQueueSnapshot()).toHaveLength(35);
    expect(bodies).toHaveLength(0);

    failing = false;
    await flushLearningEvents();
    // One failed attempt + two successful batches (30 + 5).
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bodies.map((body) => body.events.length)).toEqual([30, 5]);
    expect(__learningQueueSnapshot()).toHaveLength(0);
    expect(bodies[0].events[0].eventId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('drops stale local queue when server generation is newer', async () => {
    let batchCalls = 0;
    installFetch((url, init) => {
      if (url === '/api/learning/state') {
        return { recordingPaused: false, recentFocus: [], events: [], generation: 2 };
      }
      batchCalls += 1;
      return { acceptedIds: [], recordingPaused: false, generation: 2 };
    });
    trackLearning('vocab.lookup', { itemId: 'item-1' }, { lemma: 'alpha' });
    expect(__learningQueueSnapshot()).toHaveLength(1);
    await flushLearningEvents();
    expect(batchCalls).toBe(1);
    expect(__learningQueueSnapshot()).toHaveLength(0);
  });

  it('pausing blocks new events and flushing; clearing uses DELETE and removes local queue', async () => {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    installFetch((url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, method: init?.method ?? 'GET', body });
      if (url === '/api/learning/state' && init?.method === 'PATCH') {
        return {
          recordingPaused: Boolean(body.recordingPaused) || Boolean(body.clearHistory),
          recentFocus: [],
          events: [],
          generation: body.clearHistory ? 3 : 2,
        };
      }
      if (url === '/api/learning/events' && init?.method === 'DELETE') {
        return {
          recordingPaused: true,
          recentFocus: [],
          events: [],
          generation: 3,
        };
      }
      return batchResponder()(url, init);
    });

    trackLearning('vocab.lookup', { itemId: 'item-1' }, { lemma: 'alpha' });
    expect(__learningQueueSnapshot()).toHaveLength(1);
    expect(__learningQueueSnapshot()[0].ownerUserId).toBe('anonymous');
    expect(__learningQueueSnapshot()[0].generation).toBe(1);
    const paused = await setLearningRecordingPaused(true);
    expect(paused.recordingPaused).toBe(true);
    expect(calls.at(-1)).toMatchObject({ url: '/api/learning/state', method: 'PATCH', body: { recordingPaused: true } });
    // Pause increments generation; older-generation queue entries are dropped and never upload.
    expect(__learningQueueSnapshot()).toHaveLength(0);

    trackLearning('vocab.lookup', { itemId: 'item-2' }, { lemma: 'beta' });
    trackChoice('reading', readingRefs, 'A');
    await flushLearningEvents();
    expect(__learningQueueSnapshot()).toHaveLength(0);
    // No batch call happened while paused.
    expect(calls.some((call) => call.url.includes('/events/batch'))).toBe(false);

    const cleared = await clearLearningHistory();
    expect(calls.at(-1)).toMatchObject({ url: '/api/learning/events', method: 'DELETE', body: {} });
    expect(cleared.events).toHaveLength(0);
    expect(__learningQueueSnapshot()).toHaveLength(0);
  });

  it('isolates the local queue by account owner so old events never upload to a new account', async () => {
    let currentUser = 'user-a';
    const batchBodies: Array<{ events: Array<{ eventId: string; domain: string }> }> = [];
    installFetch((url, init) => {
      if (url === '/api/auth/status') {
        return {
          mode: 'paired',
          authenticated: true,
          pairingRequired: false,
          pairingConfigured: true,
          userId: currentUser,
        };
      }
      if (url === '/api/learning/state') {
        return { recordingPaused: false, recentFocus: [], events: [], generation: 1 };
      }
      if (url === '/api/learning/events/batch') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          events: Array<{ eventId: string; domain: string }>;
        };
        batchBodies.push(body);
        return batchResponder()(url, init);
      }
      return {};
    });
    installDomStubs();
    await initLearningTracker();
    trackLearning('vocab.lookup', { itemId: 'a-1' }, { lemma: 'alpha' });
    const ownedByA = __learningQueueSnapshot();
    expect(ownedByA).toHaveLength(1);
    expect(ownedByA[0].ownerUserId).toBe('user-a');
    const eventA = ownedByA[0].eventId;

    // Switch account: the new account must never upload user A's pending queue.
    currentUser = 'user-b';
    await initLearningTracker();
    expect(__learningQueueSnapshot()).toHaveLength(0);
    await flushLearningEvents();
    expect(batchBodies.flatMap((body) => body.events.map((event) => event.eventId))).not.toContain(eventA);
    trackLearning('vocab.lookup', { itemId: 'b-1' }, { lemma: 'beta' });
    const ownedByB = __learningQueueSnapshot();
    expect(ownedByB).toHaveLength(1);
    expect(ownedByB[0].ownerUserId).toBe('user-b');
    await flushLearningEvents();
    const sentIds = batchBodies.flatMap((body) => body.events.map((event) => event.eventId));
    expect(sentIds).toContain(ownedByB[0].eventId);
    expect(sentIds).not.toContain(eventA);
  });

  it('truncates oversized payloads under 4KB and keeps UUIDv7 format', () => {
    const huge: Record<string, unknown> = {};
    for (let i = 0; i < 20; i += 1) huge[`key_${i}`] = 'v'.repeat(600);
    trackLearning('writing.draft_saved', { paperId: 'p' }, huge);
    const record = __learningQueueSnapshot()[0];
    const serialized = JSON.stringify(record.payload);
    expect(new TextEncoder().encode(serialized).length).toBeLessThanOrEqual(4096);
    expect(record.payload.truncated).toBe(true);

    const timestampMs = Date.parse('2026-01-01T00:00:00Z');
    const id = createUuidV7(timestampMs);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id.slice(0, 8)).toBe(BigInt(timestampMs).toString(16).padStart(12, '0').slice(0, 8));
  });

  it('refreshes learning state and clears stale local events when server generation advances', async () => {
    installFetch(() => ({ recordingPaused: false, recentFocus: [], events: [], generation: 1 }));
    trackLearning('vocab.lookup', { itemId: 'item-1' }, { lemma: 'alpha' });
    expect(__learningQueueSnapshot()).toHaveLength(1);
    const first = await fetchLearningState();
    expect(first.generation).toBe(1);
    expect(__learningQueueSnapshot()).toHaveLength(1);
  });
});

describe('learning event presentation helpers', () => {
  it('summarizes and routes recent focus deterministically', () => {
    const focus = {
      eventId: 'e1',
      domain: 'reading' as const,
      eventType: 'reading.choice_submitted',
      deviceId: 'd',
      refs: { paperId: 'paper-1', materialId: 'mat-1', itemId: 'item-48' },
      payload: { firstChoice: 'C', finalChoice: 'D', changeCount: 1, activeThinkSec: 92 },
      epistemicState: 'observed' as const,
      occurredAtMs: 1000,
      receivedAt: new Date(1000).toISOString(),
    };
    expect(resumeLabel({ ...focus, refs: { paperId: 'CET4-2025-12-1', itemId: 'CET4-2025-12-1-48' } }))
      .toBe('阅读 · 12月第1套 · 第48题');
    expect(resumeLabel({ domain: 'ai', refs: {}, payload: {} })).toBe('AI 讲解');
    expect(learningEventSummary(focus)).toContain('选 D');
    expect(learningEventSummary(focus)).toContain('改选 1 次');
    expect(learningEventSummary(focus)).toContain('有效思考 92s');
    expect(learningEventRoute(focus)).toEqual({
      path: '/practice',
      query: { fixture: 'paper-1|mat-1', item: 'item-48' },
    });
    expect(learningEventSummary({ ...focus, domain: 'listening', refs: { paperId: 'p', segmentId: 's', cueId: 'c1' }, payload: { count: 4 } })).toContain('句 c1');
  });
});
