import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';

const paperId = 'CET4-2025-12-1';
const sampleRate = 22050;
const bytesPerSample = 2;

interface SectionMeta {
  id: string;
  segments: Array<{ segmentId: string; startMs: number; endMs: number }>;
}

let db: DbClient;
let app: FastifyInstance;

beforeAll(async () => {
  db = await createTestDb();
  app = await buildApp({
    db,
    env: { ...process.env, LLM_API_KEY: '' },
    autoImportManifest: true,
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

function sampleAt(ms: number) {
  return Math.round((ms * sampleRate) / 1000);
}

async function sectionMeta(id: string): Promise<SectionMeta> {
  const res = await app.inject({ method: 'GET', url: `/api/official/papers/${paperId}/catalog` });
  expect(res.statusCode).toBe(200);
  const sections = res.json().listeningSections as SectionMeta[];
  const section = sections.find((item) => item.id === id);
  expect(section).toBeDefined();
  expect(section!.segments.length).toBeGreaterThan(0);
  return section!;
}

function clip(query: string, headers?: Record<string, string>) {
  return app.inject({
    method: 'GET',
    url: `/api/official/audio/${paperId}/clip${query}`,
    headers,
  });
}

function parseWav(buffer: Buffer) {
  expect(buffer.length).toBeGreaterThanOrEqual(44);
  expect(buffer.toString('ascii', 0, 4)).toBe('RIFF');
  expect(buffer.readUInt32LE(4)).toBe(buffer.length - 8);
  expect(buffer.toString('ascii', 8, 12)).toBe('WAVE');
  expect(buffer.toString('ascii', 12, 16)).toBe('fmt ');
  expect(buffer.readUInt32LE(16)).toBe(16);
  expect(buffer.readUInt16LE(20)).toBe(1); // PCM
  expect(buffer.readUInt16LE(22)).toBe(1); // mono
  expect(buffer.readUInt32LE(24)).toBe(sampleRate);
  expect(buffer.readUInt32LE(28)).toBe(sampleRate * bytesPerSample);
  expect(buffer.readUInt16LE(32)).toBe(bytesPerSample);
  expect(buffer.readUInt16LE(34)).toBe(16);
  expect(buffer.toString('ascii', 36, 40)).toBe('data');
  const dataBytes = buffer.readUInt32LE(40);
  expect(dataBytes).toBe(buffer.length - 44);
  expect(dataBytes % bytesPerSample).toBe(0);
  return {
    pcm: buffer.subarray(44),
    dataBytes,
    durationMs: dataBytes / ((sampleRate * bytesPerSample) / 1000),
  };
}

describe('versioned original recording', () => {
  it('streams the same bytes for seeks, validates suffixes and revalidates stale clients', async () => {
    const catalog = await app.inject({ url: `/api/official/papers/${paperId}/catalog` });
    const url = catalog.json().validation.audioUrl as string;
    const base = `/api/official/audio/${paperId}`;
    const full = await app.inject({ url: base });
    const etag = String(full.headers.etag);
    expect(url).toBe(`${base}?v=${etag.slice(1, -1)}`);
    expect(full.headers['cache-control']).toContain('no-cache');
    const head = await app.inject({ method: 'HEAD', url });
    expect(Number(head.headers['content-length'])).toBe(full.rawPayload.length);
    expect(head.headers['cache-control']).toContain('immutable');
    expect(head.rawPayload.length).toBe(0);
    const seek = await app.inject({ url, headers: { range: 'bytes=1-16', 'if-range': etag } });
    expect(seek.statusCode).toBe(206);
    expect(seek.rawPayload).toEqual(full.rawPayload.subarray(1, 17));
    const suffix = await app.inject({ url, headers: { range: 'bytes=-8' } });
    expect(suffix.rawPayload).toEqual(full.rawPayload.subarray(-8));
    for (const range of ['bytes=15-3', 'bytes=-0', `bytes=${full.rawPayload.length}-`]) {
      const invalid = await app.inject({ url, headers: { range } });
      expect(invalid.statusCode).toBe(416);
      expect(invalid.headers['content-range']).toBe(`bytes */${full.rawPayload.length}`);
    }
    expect((await app.inject({ url: base, headers: { 'if-none-match': etag } })).statusCode).toBe(304);
    const changed = await app.inject({ url: base, headers: { range: 'bytes=100-', 'if-range': '"old"' } });
    expect(changed.statusCode).toBe(200);
    expect(changed.rawPayload.equals(full.rawPayload)).toBe(true);
    expect((await app.inject({ url: `${base}?v=old` })).statusCode).toBe(404);
  });
});

describe('real official audio clips', () => {
  it('serves section A as canonical 44-byte-header PCM WAV 22050Hz mono 16-bit with the real duration', async () => {
    const section = await sectionMeta('A');
    const startMs = Math.min(...section.segments.map((segment) => segment.startMs));
    const endMs = Math.max(...section.segments.map((segment) => segment.endMs));

    const res = await clip('?section=A');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^audio\/wav(?:;|$)/);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);

    const wav = parseWav(res.rawPayload);
    const expectedSamples = sampleAt(endMs) - sampleAt(startMs);
    expect(wav.pcm.length).toBe(expectedSamples * bytesPerSample);
    expect(Math.abs(wav.durationMs - (endMs - startMs))).toBeLessThanOrEqual(0.1);
  });

  it('matches each sub-segment clip against the same interval of the whole section byte-for-byte', async () => {
    const section = await sectionMeta('A');
    const sectionStartMs = Math.min(...section.segments.map((segment) => segment.startMs));

    const sectionRes = await clip('?section=A');
    expect(sectionRes.statusCode).toBe(200);
    const sectionWav = parseWav(sectionRes.rawPayload);

    for (const segment of section.segments) {
      const res = await clip(`?segmentId=${encodeURIComponent(segment.segmentId)}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^audio\/wav(?:;|$)/);
      expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);

      const wav = parseWav(res.rawPayload);
      const expectedSamples = sampleAt(segment.endMs) - sampleAt(segment.startMs);
      expect(wav.pcm.length).toBe(expectedSamples * bytesPerSample);
      expect(Math.abs(wav.durationMs - (segment.endMs - segment.startMs))).toBeLessThanOrEqual(0.1);

      const offsetBytes = (sampleAt(segment.startMs) - sampleAt(sectionStartMs)) * bytesPerSample;
      expect(offsetBytes).toBeGreaterThanOrEqual(0);
      expect(offsetBytes + wav.pcm.length).toBeLessThanOrEqual(sectionWav.pcm.length);
      expect(wav.pcm.equals(sectionWav.pcm.subarray(offsetBytes, offsetBytes + wav.pcm.length))).toBe(true);

      // Interior bytes away from header and clip edges must also be identical.
      const midStart = Math.floor(wav.pcm.length / 4);
      const midEnd = wav.pcm.length - midStart;
      expect(midEnd - midStart).toBeGreaterThan(0);
      expect(
        wav.pcm
          .subarray(midStart, midEnd)
          .equals(sectionWav.pcm.subarray(offsetBytes + midStart, offsetBytes + midEnd)),
      ).toBe(true);
    }
  });

  it('supports HTTP Range reads over the clipped WAV including header-crossing and suffix ranges', async () => {
    const fullRes = await clip('?section=A');
    expect(fullRes.statusCode).toBe(200);
    const full = fullRes.rawPayload;
    const total = full.length;

    const ranges = [
      { header: 'bytes=0-43', start: 0, end: 43 },
      { header: 'bytes=40-103', start: 40, end: 103 },
      { header: 'bytes=44-143', start: 44, end: 143 },
      { header: `bytes=${total - 64}-`, start: total - 64, end: total - 1 },
      { header: 'bytes=-64', start: total - 64, end: total - 1 },
    ];
    for (const { header, start, end } of ranges) {
      const res = await clip('?section=A', { range: header });
      expect(res.statusCode).toBe(206);
      expect(res.headers['content-type']).toMatch(/^audio\/wav(?:;|$)/);
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-range']).toBe(`bytes ${start}-${end}/${total}`);
      expect(Number(res.headers['content-length'])).toBe(end - start + 1);
      expect(res.rawPayload.equals(full.subarray(start, end + 1))).toBe(true);
    }

    const outOfBounds = await clip('?section=A', { range: `bytes=${total}-` });
    expect(outOfBounds.statusCode).toBe(416);
    expect(outOfBounds.headers['content-range']).toBe(`bytes */${total}`);
  });

  it('rejects malformed selectors, unknown or cross-paper segments, and invalid paper ids', async () => {
    const malformedQueries = [
      '',
      '?section=D',
      '?section=a',
      '?section=A&segmentId=CET4-2025-12-1-SEG-N2',
      '?segmentId=',
      '?section=A&unexpected=1',
    ];
    for (const query of malformedQueries) {
      const res = await clip(query);
      expect(res.statusCode, query).toBe(400);
      expect(res.json()).toEqual({ error: 'INVALID_CLIP' });
    }

    const unknownSegment = await clip('?segmentId=CET4-2025-12-1-SEG-X9');
    expect(unknownSegment.statusCode).toBe(404);
    expect(unknownSegment.json()).toEqual({ error: 'CLIP_NOT_FOUND' });

    const injectedSegment = await clip(`?segmentId=${encodeURIComponent("' OR 1=1 --")}`);
    expect(injectedSegment.statusCode).toBe(404);
    expect(injectedSegment.json()).toEqual({ error: 'CLIP_NOT_FOUND' });

    const crossPaperSegment = await clip(`?segmentId=${encodeURIComponent('CET4-2025-06-1-SEG-N2')}`);
    expect(crossPaperSegment.statusCode).toBe(404);
    expect(crossPaperSegment.json()).toEqual({ error: 'CLIP_NOT_FOUND' });

    const crossPaperRequest = await app.inject({
      method: 'GET',
      url: `/api/official/audio/CET4-2025-06-1/clip?segmentId=${encodeURIComponent('CET4-2025-12-1-SEG-N2')}`,
    });
    expect(crossPaperRequest.statusCode).toBe(404);
    expect(crossPaperRequest.json()).toEqual({ error: 'OFFICIAL_AUDIO_NOT_FOUND' });

    const invalidPaper = await app.inject({
      method: 'GET',
      url: '/api/official/audio/CET4.2025/clip?section=A',
    });
    expect(invalidPaper.statusCode).toBe(404);
    expect(invalidPaper.json()).toEqual({ error: 'OFFICIAL_AUDIO_NOT_FOUND' });
  });

  it('allows previewing an unreviewed segment without changing review or publication state', async () => {
    const segmentId = 'CET4-2025-12-1-SEG-N2';
    const segmentsBefore = await db.query(`SELECT segment_id, start_ms, end_ms, timing_source, review_state, updated_at
         FROM listening_segments WHERE paper_id = $1 ORDER BY segment_id`, [paperId]) as Array<Record<string, unknown>>;
    const target = segmentsBefore.find((row) => row.segment_id === segmentId);
    expect(target).toBeDefined();
    expect(target!.review_state).toBe('draft');
    expect(target!.timing_source).toBe('auto_aligned');

    const papersBefore = await db.query(`SELECT paper_id, full_audio_json, current_paper_version, exam_publishable, updated_at
         FROM papers WHERE paper_id = $1`, [paperId]);
    const materialsBefore = await db.query(`SELECT material_id, review_state, transcript_version, updated_at
         FROM materials WHERE paper_id = $1 ORDER BY material_id`, [paperId]);
    const itemsBefore = await db.query(`SELECT item_id, audio_mapping, item_publishable, transcription_state, key_state, evidence_state, updated_at
         FROM items WHERE paper_id = $1 ORDER BY item_id`, [paperId]);
    const revisionsBefore = await db.queryOne('SELECT COUNT(*) AS count FROM material_revisions');

    const segmentRes = await clip(`?segmentId=${encodeURIComponent(segmentId)}`);
    expect(segmentRes.statusCode).toBe(200);
    expect(parseWav(segmentRes.rawPayload).pcm.length).toBeGreaterThan(0);

    const sectionRes = await clip('?section=A');
    expect(sectionRes.statusCode).toBe(200);
    expect(parseWav(sectionRes.rawPayload).pcm.length).toBeGreaterThan(0);

    const segmentsAfter = await db.query(`SELECT segment_id, start_ms, end_ms, timing_source, review_state, updated_at
         FROM listening_segments WHERE paper_id = $1 ORDER BY segment_id`, [paperId]);
    const papersAfter = await db.query(`SELECT paper_id, full_audio_json, current_paper_version, exam_publishable, updated_at
         FROM papers WHERE paper_id = $1`, [paperId]);
    const materialsAfter = await db.query(`SELECT material_id, review_state, transcript_version, updated_at
         FROM materials WHERE paper_id = $1 ORDER BY material_id`, [paperId]);
    const itemsAfter = await db.query(`SELECT item_id, audio_mapping, item_publishable, transcription_state, key_state, evidence_state, updated_at
         FROM items WHERE paper_id = $1 ORDER BY item_id`, [paperId]);
    const revisionsAfter = await db.queryOne('SELECT COUNT(*) AS count FROM material_revisions');

    expect(segmentsAfter).toEqual(segmentsBefore);
    expect(papersAfter).toEqual(papersBefore);
    expect(materialsAfter).toEqual(materialsBefore);
    expect(itemsAfter).toEqual(itemsBefore);
    expect(revisionsAfter).toEqual(revisionsBefore);
  });
});
