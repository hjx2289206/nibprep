import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AssetStore } from './storage.js';

export type ByteRangeResult =
  | { kind: 'full' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' };

function headerString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.join(',');
  return value;
}

export function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  const raw = headerString(ifNoneMatch);
  if (!raw) return false;
  const normalizedTarget = etag.replace(/^W\//, '').trim();
  return raw.split(',').some((part) => {
    const candidate = part.trim();
    if (candidate === '*') return true;
    return candidate.replace(/^W\//, '').trim() === normalizedTarget;
  });
}

function ifRangeMatches(ifRange: string, etag: string): boolean {
  const value = ifRange.trim();
  if (!value) return true;
  if (value.startsWith('W/') || etag.startsWith('W/')) return false;
  // A date or a different strong entity-tag means the range must be ignored.
  return value === etag;
}

export function parseByteRange(
  rangeHeader: string | undefined,
  size: number,
  ifRange: string | undefined,
  etag: string,
): ByteRangeResult {
  if (!rangeHeader) return { kind: 'full' };
  if (ifRange && !ifRangeMatches(ifRange, etag)) return { kind: 'full' };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { kind: 'unsatisfiable' };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { kind: 'unsatisfiable' };
  if (size <= 0) return { kind: 'unsatisfiable' };

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const start = Math.max(0, size - suffix);
    const end = size - 1;
    if (start > end) return { kind: 'unsatisfiable' };
    return { kind: 'range', start, end };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
    return { kind: 'unsatisfiable' };
  }
  let end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' };
  if (end >= size) end = size - 1;
  return { kind: 'range', start, end };
}

export interface StreamRemoteSource {
  store: AssetStore;
  bucket: string;
  objectKey: string;
}

export interface AssetStreamSource {
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  localFile?: string;
  remote?: StreamRemoteSource;
}

export interface AssetStreamOptions {
  versioned?: boolean;
  notFoundError?: string;
  unavailableError?: string;
  cacheControl?: string;
  downloadFileName?: string | null;
  noSniff?: boolean;
}

export function sanitizeDownloadFilename(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f"\\/]+/g, '_').trim();
  return cleaned || 'download';
}

function contentDisposition(filename: string): string {
  const safe = sanitizeDownloadFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

/**
 * Shared Range/ETag/HEAD response path for official tracks and private assets.
 * RustFS is tried first when available; a read failure before headers are sent
 * falls back to the local cold copy. Errors after streaming starts abort the
 * response instead of silently serving mixed bytes.
 */
export async function sendAssetStream(
  req: FastifyRequest,
  reply: FastifyReply,
  source: AssetStreamSource,
  options: AssetStreamOptions = {},
): Promise<FastifyReply> {
  const notFoundError = options.notFoundError ?? 'ASSET_NOT_FOUND';
  const unavailableError = options.unavailableError ?? 'ASSET_UNAVAILABLE';
  const etag = `"${source.sha256}"`;
  let cacheControl = options.cacheControl ?? 'private, no-cache';

  if (options.versioned) {
    const query = req.query as Record<string, unknown>;
    const rawVersion = query.v;
    const version = typeof rawVersion === 'string' ? rawVersion : undefined;
    if (rawVersion !== undefined && (version === undefined || version !== source.sha256)) {
      return reply
        .code(404)
        .header('Cache-Control', 'no-store')
        .send({ error: notFoundError });
    }
    cacheControl =
      version !== undefined
        ? 'private, max-age=31536000, immutable'
        : 'private, no-cache';
  }

  if (etagMatches(req.headers['if-none-match'], etag)) {
    return reply
      .code(304)
      .header('ETag', etag)
      .header('Cache-Control', cacheControl)
      .header('Accept-Ranges', 'bytes')
      .send();
  }

  const rawRange = headerString(req.headers.range);
  const rawIfRange = headerString(req.headers['if-range']);
  const range = parseByteRange(rawRange, source.sizeBytes, rawIfRange, etag);
  if (range.kind === 'unsatisfiable') {
    return reply
      .code(416)
      .header('Content-Range', `bytes */${source.sizeBytes}`)
      .header('Cache-Control', 'no-store')
      .send();
  }

  const partial = range.kind === 'range';
  const start = range.kind === 'range' ? range.start : 0;
  const end = range.kind === 'range' ? range.end : Math.max(0, source.sizeBytes - 1);
  const contentLength = source.sizeBytes === 0 ? 0 : end - start + 1;
  const isHead = req.method.toUpperCase() === 'HEAD';

  let stream: Readable | undefined;
  let remoteOk = false;

  if (source.remote) {
    try {
      if (isHead) {
        const head = await source.remote.store.headObject(source.remote.objectKey);
        if (!head) throw new Error('ASSET_OBJECT_MISSING');
      } else {
        const object = await source.remote.store.getObject(
          source.remote.objectKey,
          partial ? { start, end } : undefined,
        );
        if (!object) throw new Error('ASSET_OBJECT_MISSING');
        stream = object.stream;
      }
      remoteOk = true;
    } catch (error) {
      req.log.error(error);
      if (!source.localFile) {
        return reply
          .code(503)
          .header('Cache-Control', 'no-store')
          .send({ error: unavailableError });
      }
    }
  }

  if (!remoteOk) {
    if (!source.localFile) {
      if (!source.remote) {
        return reply.code(404).send({ error: notFoundError });
      }
      return reply
        .code(503)
        .header('Cache-Control', 'no-store')
        .send({ error: unavailableError });
    }
    try {
      const stat = await fs.stat(source.localFile);
      if (!stat.isFile()) throw new Error('ASSET_LOCAL_FILE_MISSING');
    } catch (error) {
      req.log.error(error);
      if (source.remote) {
        return reply
          .code(503)
          .header('Cache-Control', 'no-store')
          .send({ error: unavailableError });
      }
      return reply.code(404).send({ error: notFoundError });
    }
    if (!isHead) {
      stream = partial
        ? createReadStream(source.localFile, { start, end })
        : createReadStream(source.localFile);
    }
  }

  if (!isHead && !stream) {
    return reply
      .code(503)
      .header('Cache-Control', 'no-store')
      .send({ error: unavailableError });
  }

  reply
    .code(partial ? 206 : 200)
    .header('ETag', etag)
    .header('Cache-Control', cacheControl)
    .header('Accept-Ranges', 'bytes')
    .header('Content-Type', source.mimeType)
    .header('Content-Length', String(contentLength));
  if (options.noSniff) reply.header('X-Content-Type-Options', 'nosniff');
  if (partial) {
    reply.header('Content-Range', `bytes ${start}-${end}/${source.sizeBytes}`);
  }
  if (options.downloadFileName) {
    reply.header('Content-Disposition', contentDisposition(options.downloadFileName));
  }

  // Fastify's auto-HEAD route replaces an empty/undefined payload with
  // Content-Length: 0. A Readable payload makes its HEAD handler resume and
  // drop the body while preserving the explicit Content-Length above.
  if (isHead) return reply.send(Readable.from([]));

  stream!.on('error', (error) => {
    req.log.error(error);
    if (!reply.raw.destroyed) reply.raw.destroy(error);
  });
  return reply.send(stream);
}
