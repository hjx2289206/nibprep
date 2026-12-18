import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import type { AssetStoreConfig, RustFsConfig } from './config.js';

export type AssetStorageProvider = 'rustfs' | 'local';

export interface AssetPutOptions {
  contentType: string;
  sha256: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export interface AssetObjectRange {
  start: number;
  end: number;
}

export interface AssetObjectHead {
  size: number;
  contentType?: string;
  etag?: string;
  sha256?: string;
}

export interface AssetObjectStream {
  stream: Readable;
  contentLength: number;
  contentRange?: string;
  etag?: string;
  contentType?: string;
  statusCode: 200 | 206;
}

export interface AssetStore {
  readonly provider: AssetStorageProvider;
  readonly bucket: string;
  putObject(key: string, data: Buffer, options: AssetPutOptions): Promise<{ size: number; etag?: string }>;
  headObject(key: string): Promise<AssetObjectHead | null>;
  getObject(key: string, range?: AssetObjectRange): Promise<AssetObjectStream | null>;
  deleteObject(key: string): Promise<void>;
  checkBucket?(): Promise<{ ok: boolean; error?: string }>;
  close?(): Promise<void>;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
};

function mimeFromKey(key: string): string {
  return MIME_BY_EXTENSION[path.extname(key).toLowerCase()] ?? 'application/octet-stream';
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (candidate.$metadata?.httpStatusCode === 404) return true;
  return (
    candidate.name === 'NoSuchKey' ||
    candidate.name === 'NotFound' ||
    candidate.name === 'NoSuchBucket' ||
    candidate.Code === 'NoSuchKey' ||
    candidate.Code === 'NotFound'
  );
}

function wrapStoreError(action: string, error: unknown): Error {
  if (error instanceof Error && error.message.startsWith('ASSET_STORE_ERROR')) return error;
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error : undefined;
  const wrapped = new Error(`ASSET_STORE_ERROR:${action}:${message}`, { cause });
  return wrapped;
}

function toNodeReadable(body: unknown): Readable {
  if (body instanceof Readable) return body;
  if (body && typeof body === 'object') {
    const asyncIterable = body as AsyncIterable<Uint8Array | Buffer | string>;
    if (typeof asyncIterable[Symbol.asyncIterator] === 'function') {
      return Readable.from(asyncIterable);
    }
    const webCandidate = body as { transformToWebStream?: () => unknown };
    if (typeof webCandidate.transformToWebStream === 'function') {
      const web = webCandidate.transformToWebStream() as NodeWebReadableStream<Uint8Array>;
      return Readable.fromWeb(web as never);
    }
  }
  throw new Error('ASSET_STORE_ERROR:empty_body');
}

const MULTIPART_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MULTIPART_PART_BYTES = 8 * 1024 * 1024;

export function createRustFsClient(config: RustFsConfig): S3Client {
  return new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

export class RustFsAssetStore implements AssetStore {
  readonly provider = 'rustfs' as const;
  readonly bucket: string;
  private readonly config: RustFsConfig;
  private readonly client: S3Client;

  constructor(config: RustFsConfig, client?: S3Client) {
    this.config = config;
    this.bucket = config.bucket;
    this.client = client ?? createRustFsClient(config);
  }

  async putObject(
    key: string,
    data: Buffer,
    options: AssetPutOptions,
  ): Promise<{ size: number; etag?: string }> {
    const metadata: Record<string, string> = {
      ...(options.metadata ?? {}),
      sha256: options.sha256,
    };
    try {
      if (data.length >= MULTIPART_THRESHOLD_BYTES) {
        return await this.putMultipart(key, data, options, metadata);
      }
      const response = await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: data,
          ContentLength: data.length,
          ContentType: options.contentType,
          CacheControl: options.cacheControl,
          Metadata: metadata,
        }),
      );
      return { size: data.length, etag: response.ETag };
    } catch (error) {
      throw wrapStoreError('put', error);
    }
  }

  private async putMultipart(
    key: string,
    data: Buffer,
    options: AssetPutOptions,
    metadata: Record<string, string>,
  ): Promise<{ size: number; etag?: string }> {
    const created = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: options.contentType,
        CacheControl: options.cacheControl,
        Metadata: metadata,
      }),
    );
    const uploadId = created.UploadId;
    if (!uploadId) throw new Error('ASSET_STORE_ERROR:multipart_missing_upload_id');
    const parts: Array<{ ETag?: string; PartNumber: number }> = [];
    try {
      let partNumber = 1;
      for (let offset = 0; offset < data.length; offset += MULTIPART_PART_BYTES) {
        const chunk = data.subarray(offset, Math.min(offset + MULTIPART_PART_BYTES, data.length));
        const uploaded = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: chunk,
            ContentLength: chunk.length,
          }),
        );
        if (!uploaded.ETag) throw new Error('ASSET_STORE_ERROR:multipart_missing_etag');
        parts.push({ ETag: uploaded.ETag, PartNumber: partNumber });
        partNumber += 1;
      }
      const completed = await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        }),
      );
      return { size: data.length, etag: completed.ETag };
    } catch (error) {
      try {
        await this.client.send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
          }),
        );
      } catch {
        // Preserve the original upload failure.
      }
      throw error;
    }
  }

  async headObject(key: string): Promise<AssetObjectHead | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        size: Number(response.ContentLength ?? 0),
        contentType: response.ContentType,
        etag: response.ETag,
        sha256: response.Metadata?.sha256,
      };
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw wrapStoreError('head', error);
    }
  }

  async getObject(key: string, range?: AssetObjectRange): Promise<AssetObjectStream | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range: range ? `bytes=${range.start}-${range.end}` : undefined,
        }),
      );
      if (!response.Body) return null;
      const stream = toNodeReadable(response.Body);
      const contentLength =
        response.ContentLength !== undefined
          ? Number(response.ContentLength)
          : range
            ? range.end - range.start + 1
            : 0;
      return {
        stream,
        contentLength,
        contentRange: response.ContentRange,
        etag: response.ETag,
        contentType: response.ContentType,
        statusCode: range ? 206 : 200,
      };
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw wrapStoreError('get', error);
    }
  }

  async deleteObject(key: string): Promise<void> {
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw wrapStoreError('delete', error);
    }
  }

  async checkBucket(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async close(): Promise<void> {
    this.client.destroy();
  }
}

function resolveLocalObjectPath(rootDir: string, key: string): string {
  if (!key || key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
    throw new Error('ASSET_STORE_ERROR:invalid_object_key');
  }
  const segments = key.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('ASSET_STORE_ERROR:invalid_object_key');
  }
  const root = path.resolve(rootDir);
  const full = path.resolve(root, key);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) {
    throw new Error('ASSET_STORE_ERROR:object_key_outside_root');
  }
  return full;
}

export class LocalAssetStore implements AssetStore {
  readonly provider = 'local' as const;
  readonly bucket: string;
  private readonly rootDir: string;

  constructor(options: { rootDir: string; bucket?: string }) {
    this.rootDir = path.resolve(options.rootDir);
    this.bucket = options.bucket ?? 'local-assets';
  }

  async putObject(
    key: string,
    data: Buffer,
    options: AssetPutOptions,
  ): Promise<{ size: number; etag?: string }> {
    const target = resolveLocalObjectPath(this.rootDir, key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fs.writeFile(temp, data, { mode: 0o600 });
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw wrapStoreError('put', error);
    }
    return { size: data.length, etag: `"${options.sha256}"` };
  }

  async headObject(key: string): Promise<AssetObjectHead | null> {
    const target = resolveLocalObjectPath(this.rootDir, key);
    try {
      const stat = await fs.stat(target);
      if (!stat.isFile()) return null;
      return { size: stat.size, contentType: mimeFromKey(key) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw wrapStoreError('head', error);
    }
  }

  async getObject(key: string, range?: AssetObjectRange): Promise<AssetObjectStream | null> {
    const target = resolveLocalObjectPath(this.rootDir, key);
    let size: number;
    try {
      const stat = await fs.stat(target);
      if (!stat.isFile()) return null;
      size = stat.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw wrapStoreError('get', error);
    }
    if (range) {
      if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= size) {
        throw new Error('ASSET_STORE_ERROR:invalid_range');
      }
      const stream = createReadStream(target, { start: range.start, end: range.end });
      return {
        stream,
        contentLength: range.end - range.start + 1,
        contentRange: `bytes ${range.start}-${range.end}/${size}`,
        statusCode: 206,
        contentType: mimeFromKey(key),
      };
    }
    return {
      stream: createReadStream(target),
      contentLength: size,
      statusCode: 200,
      contentType: mimeFromKey(key),
    };
  }

  async deleteObject(key: string): Promise<void> {
    const target = resolveLocalObjectPath(this.rootDir, key);
    try {
      await fs.unlink(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw wrapStoreError('delete', error);
    }
  }

  async checkBucket(): Promise<{ ok: boolean; error?: string }> {
    try {
      await fs.mkdir(this.rootDir, { recursive: true });
      await fs.access(this.rootDir);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async close(): Promise<void> {
    // no sockets to close
  }
}

interface MemoryObject {
  data: Buffer;
  contentType: string;
  sha256: string;
}

/** Deterministic in-memory store for asset service and route tests. */
export class InMemoryAssetStore implements AssetStore {
  readonly provider: AssetStorageProvider;
  readonly bucket: string;
  readonly objects = new Map<string, MemoryObject>();
  private readonly failGets: boolean;
  private readonly failPuts: boolean;
  private readonly failDeletes: boolean;

  constructor(options?: {
    provider?: AssetStorageProvider;
    bucket?: string;
    failGets?: boolean;
    failPuts?: boolean;
    failDeletes?: boolean;
  }) {
    this.provider = options?.provider ?? 'rustfs';
    this.bucket = options?.bucket ?? 'test-assets';
    this.failGets = options?.failGets ?? false;
    this.failPuts = options?.failPuts ?? false;
    this.failDeletes = options?.failDeletes ?? false;
  }

  async putObject(
    key: string,
    data: Buffer,
    options: AssetPutOptions,
  ): Promise<{ size: number; etag?: string }> {
    if (this.failPuts) throw new Error('ASSET_STORE_ERROR:injected_put_failure');
    const copy = Buffer.from(data);
    this.objects.set(key, { data: copy, contentType: options.contentType, sha256: options.sha256 });
    return { size: copy.length, etag: `"${options.sha256}"` };
  }

  async headObject(key: string): Promise<AssetObjectHead | null> {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      size: object.data.length,
      contentType: object.contentType,
      etag: `"${object.sha256}"`,
      sha256: object.sha256,
    };
  }

  async getObject(key: string, range?: AssetObjectRange): Promise<AssetObjectStream | null> {
    if (this.failGets) throw new Error('ASSET_STORE_ERROR:injected_get_failure');
    const object = this.objects.get(key);
    if (!object) return null;
    const size = object.data.length;
    if (range) {
      if (range.start < 0 || range.end < range.start || range.end >= size) {
        throw new Error('ASSET_STORE_ERROR:invalid_range');
      }
      const slice = object.data.subarray(range.start, range.end + 1);
      return {
        stream: Readable.from([slice]),
        contentLength: slice.length,
        contentRange: `bytes ${range.start}-${range.end}/${size}`,
        etag: `"${object.sha256}"`,
        contentType: object.contentType,
        statusCode: 206,
      };
    }
    return {
      stream: Readable.from([object.data]),
      contentLength: size,
      etag: `"${object.sha256}"`,
      contentType: object.contentType,
      statusCode: 200,
    };
  }

  async deleteObject(key: string): Promise<void> {
    if (this.failDeletes) throw new Error('ASSET_STORE_ERROR:injected_delete_failure');
    this.objects.delete(key);
  }

  async checkBucket(): Promise<{ ok: boolean; error?: string }> {
    return { ok: true };
  }

  async close(): Promise<void> {
    // no resources
  }
}

export function createAssetStore(config: AssetStoreConfig): AssetStore | null {
  if (config.mode === 'rustfs' && config.rustfs) {
    return new RustFsAssetStore(config.rustfs);
  }
  if (config.mode === 'local' && config.localDir) {
    return new LocalAssetStore({ rootDir: config.localDir, bucket: config.bucket });
  }
  return null;
}
