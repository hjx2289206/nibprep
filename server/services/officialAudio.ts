import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const digests = new Map<string, { version: string; hash: string }>();
const pendingDigests = new Map<string, Promise<string>>();

export function officialSourcesDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OFFICIAL_SOURCES_DIR?.trim();
  return path.resolve(configured || 'data/sources');
}

// Import, publication checks and playback must resolve the same local recording.
export function findFullTrack(dir: string) {
  for (const name of ['full-track.m4a', 'full-track.mp3', 'full-track.wav']) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || !stat.size) continue;
      fs.accessSync(file, fs.constants.R_OK);
      return { file, size: stat.size, version: `${stat.ino}:${stat.size}:${stat.ctimeMs}:${stat.mtimeMs}` };
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return null;
}

export function officialAudio(paperId: string, env: NodeJS.ProcessEnv = process.env) {
  if (!/^[A-Za-z0-9_-]+$/.test(paperId)) return null;
  return findFullTrack(path.join(officialSourcesDir(env), paperId));
}

// Replacing a file under the same name must not transfer its previous listening approval.
export function trackHash({ file, version }: { file: string; version: string }) {
  const cached = digests.get(file);
  if (cached?.version === version) return cached.hash;
  const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  digests.set(file, { version, hash });
  return hash;
}

// Non-blocking streaming SHA-256 for request-time audio routes to avoid stalling the event loop.
export async function trackHashAsync({ file, version }: { file: string; version: string }): Promise<string> {
  const cached = digests.get(file);
  if (cached?.version === version) return cached.hash;
  const pendingKey = `${file}::${version}`;
  const inflight = pendingDigests.get(pendingKey);
  if (inflight) return inflight;
  const promise = new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => {
      const digest = hash.digest('hex');
      digests.set(file, { version, hash: digest });
      resolve(digest);
    });
  }).finally(() => {
    if (pendingDigests.get(pendingKey) === promise) {
      pendingDigests.delete(pendingKey);
    }
  });
  pendingDigests.set(pendingKey, promise);
  return promise;
}

export function mimeForAudioFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.wav') return 'audio/wav';
  return 'application/octet-stream';
}

export function audioExtensionForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.m4a' || ext === '.mp3' || ext === '.wav') return ext.slice(1);
  return 'm4a';
}

export function recordedAudio(paperId: string, raw: unknown) {
  if (typeof raw !== 'string') return null;
  let audio;
  try {
    audio = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof audio?.assetId !== 'string' || !audio.assetId.trim() ||
      !Number.isSafeInteger(audio.durationMs) || audio.durationMs <= 0) return null;
  const track = officialAudio(paperId);
  if (!track || trackHash(track) !== audio.sourceHash) return null;
  return audio as {
    assetId: string;
    sourceHash: string;
    durationMs: number;
    reviewState: string;
    stopWritingVerified: boolean;
    stopWritingAtMs: number | null;
    candidateMs?: number;
  };
}

export async function recordedAudioAsync(paperId: string, raw: unknown) {
  if (typeof raw !== 'string') return null;
  let audio;
  try {
    audio = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof audio?.assetId !== 'string' || !audio.assetId.trim() ||
      !Number.isSafeInteger(audio.durationMs) || audio.durationMs <= 0) return null;
  const track = officialAudio(paperId);
  if (!track || (await trackHashAsync(track)) !== audio.sourceHash) return null;
  return audio as {
    assetId: string;
    sourceHash: string;
    durationMs: number;
    reviewState: string;
    stopWritingVerified: boolean;
    stopWritingAtMs: number | null;
    candidateMs?: number;
  };
}
