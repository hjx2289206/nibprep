import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DbClient } from '../db/database.js';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { officialAudio, trackHash } from './officialAudio.js';
import { getOfficialPaperCatalog } from './officialPaperLoader.js';
import { sendAssetStream, type AssetStreamSource } from './assets/http.js';
import { resolveOfficialAudioTrack } from './assets/officialAudioResolver.js';
import { registerAssetRoutes } from './assets/routes.js';
import { createAssetRuntime } from './assets/runtime.js';

interface DecodedTrack {
  file: string;
  offset: number;
  bytes: number;
}

const run = promisify(execFile);
const sampleRate = 22050;
const clipQuery = z.union([
  z.object({ section: z.enum(['A', 'B', 'C']) }).strict(),
  z.object({ segmentId: z.string().min(1) }).strict(),
]);

// Decode once per recording, not per seek. Slice PCM at sample boundaries rather
// than seeking into compressed packets or relying on the browser to stop playback.
async function decodeTrack(source: string, file: string): Promise<DecodedTrack> {
  if (process.platform === 'darwin') {
    await run('/usr/bin/afconvert', ['-f', 'WAVE', '-d', `LEI16@${sampleRate}`, '-c', '1', source, file]);
  } else {
    await run('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-i', source, '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', file]);
  }
  const wav = await open(file, 'r');
  try {
    // Both decoders can insert metadata and padding before the PCM data.
    const chunk = Buffer.alloc(8);
    const { size } = await wav.stat();
    let offset = 12;
    while (offset + 8 <= size) {
      await wav.read(chunk, 0, 8, offset);
      const bytes = chunk.readUInt32LE(4);
      offset += 8;
      if (chunk.toString('ascii', 0, 4) === 'data' && bytes > 0 && offset + bytes <= size) {
        return { file, offset, bytes };
      }
      offset += bytes + (bytes & 1);
    }
    throw new Error('Missing PCM data');
  } finally {
    await wav.close();
  }
}

function wavHeader(bytes: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(bytes + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(bytes, 40);
  return header;
}

export function registerAudioClips(
  app: FastifyInstance,
  db: DbClient,
  env: NodeJS.ProcessEnv = process.env,
) {
  const runtime = createAssetRuntime(env);
  const decoded = new Map<string, Promise<DecodedTrack>>();
  let directory: Promise<string> | undefined;
  app.addHook('onClose', async () => {
    if (directory) {
      await Promise.allSettled(decoded.values());
      await rm(await directory, { recursive: true, force: true });
    }
    await runtime.store?.close?.();
  });

  // Full original recording: RustFS private Range reads with local cold-copy fallback.
  app.get('/api/official/audio/:paperId', async (req, reply) => {
    const { paperId } = req.params as { paperId: string };
    const resolved = await resolveOfficialAudioTrack(paperId, {
      db,
      env,
      store: runtime.store,
    });
    if (!resolved || (!resolved.localFile && !resolved.remote)) {
      return reply.code(404).send({ error: 'OFFICIAL_AUDIO_NOT_FOUND' });
    }
    const source: AssetStreamSource = {
      sha256: resolved.sha256,
      sizeBytes: resolved.sizeBytes,
      mimeType: resolved.mimeType,
      localFile: resolved.localFile,
      remote: resolved.remote
        ? {
            store: resolved.remote.store,
            bucket: resolved.remote.asset.bucket,
            objectKey: resolved.remote.asset.objectKey,
          }
        : undefined,
    };
    return sendAssetStream(req, reply, source, {
      versioned: true,
      notFoundError: 'OFFICIAL_AUDIO_NOT_FOUND',
      unavailableError: 'ASSET_UNAVAILABLE',
    });
  });

  registerAssetRoutes(app, db, env, {
    runtime,
    manageLifecycle: false,
  });

  app.get('/api/official/audio/:paperId/clip', async (req, reply) => {
    const { paperId } = req.params as { paperId: string };
    const query = clipQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'INVALID_CLIP' });
    const track = officialAudio(paperId, env);
    const paper = track && await getOfficialPaperCatalog(db, paperId, false);
    // Unreviewed recordings are for listening only. No attempt, key or transcript is exposed.
    if (!track || !paper?.validation.audioAvailable) return reply.code(404).send({ error: 'OFFICIAL_AUDIO_NOT_FOUND' });
    const selected = query.data;
    const parts = 'section' in selected
      ? paper.listeningSections.find(s => s.id === selected.section)?.segments
      : paper.listeningSegments.filter(s => s.segmentId === selected.segmentId);
    if (!parts?.length || parts.some(s => !Number.isSafeInteger(s.startMs) || !Number.isSafeInteger(s.endMs) || s.startMs < 0 || s.endMs <= s.startMs)) {
      return reply.code(404).send({ error: 'CLIP_NOT_FOUND' });
    }
    const first = Math.round(parts[0].startMs * sampleRate / 1000) * 2;
    const last = Math.round(parts[parts.length - 1].endMs * sampleRate / 1000) * 2;
    const hash = trackHash(track);
    let pending = decoded.get(hash);
    if (!pending) {
      directory ??= mkdtemp(path.join(tmpdir(), 'inkprep-audio-'));
      pending = directory.then(dir => decodeTrack(track.file, path.join(dir, `${hash}.wav`)));
      decoded.set(hash, pending);
    }
    let pcm;
    try {
      pcm = await pending;
    } catch (err) {
      if (decoded.get(hash) === pending) decoded.delete(hash);
      req.log.error(err);
      return reply.code(503).send({ error: 'AUDIO_DECODE_FAILED', message: '原音解码失败' });
    }
    if (last > pcm.bytes + 2 * Math.ceil(sampleRate / 1000)) return reply.code(422).send({ error: 'CLIP_OUT_OF_BOUNDS' });
    const bytes = Math.min(last, pcm.bytes) - first;
    if (bytes <= 0) return reply.code(422).send({ error: 'CLIP_OUT_OF_BOUNDS' });
    const size = 44 + bytes;
    let start = 0, end = size - 1;
    reply.header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, no-cache');
    if (req.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (range?.[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else if (range?.[2]) {
        start = Math.max(0, size - Number(range[2]));
      } else {
        start = size;
      }
      if (start > end) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
      reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    const { file, offset } = pcm;
    async function* clip() {
      if (start < 44) yield wavHeader(bytes).subarray(start, end + 1);
      if (end >= 44) yield* createReadStream(file, {
        start: offset + first + Math.max(0, start - 44), end: offset + first + end - 44,
      });
    }
    return reply.type('audio/wav').header('Content-Length', end - start + 1).send(Readable.from(clip(), { objectMode: false }));
  });
}
