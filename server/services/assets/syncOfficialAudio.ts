import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../../db/database.js';
import {
  audioExtensionForFile,
  findFullTrack,
  mimeForAudioFile,
} from '../officialAudio.js';
import { MediaAssetError } from './errors.js';
import { sha256Buffer, sha256Readable } from './hash.js';
import {
  findOfficialAssetForPaper,
  registerMediaAsset,
} from './mediaAssets.js';
import type { AssetStore } from './storage.js';

export interface SyncOfficialAudioOptions {
  db: DbClient;
  store: AssetStore;
  paperId: string;
  sourceDir: string;
  verifyObjectHash?: boolean;
}

export interface SyncOfficialAudioReport {
  paperId: string;
  sourceFile: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  bucket: string;
  objectKey: string;
  assetId: string;
  uploaded: boolean;
  reused: boolean;
  verified: boolean;
  assetCreated: boolean;
  sourceHashMatched: boolean | null;
}

interface PaperRow {
  paper_id: string;
  exam: string | null;
  full_audio_json: unknown;
}

function parseRecordedAudio(raw: unknown): { sourceHash?: string; assetId?: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    return {
      sourceHash: typeof record.sourceHash === 'string' ? record.sourceHash : undefined,
      assetId: typeof record.assetId === 'string' ? record.assetId : undefined,
    };
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return parseRecordedAudio(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return {};
}

function safePathSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned || fallback;
}

/**
 * Migrates one explicitly supplied local full-track recording into the private
 * object store, verifies sha256/size, and registers/updates core.media_assets.
 * Refuses to overwrite when the local file no longer matches the recorded
 * full_audio_json.sourceHash (human review/import evidence must not drift).
 */
export async function syncOfficialAudioToStore(
  options: SyncOfficialAudioOptions,
): Promise<SyncOfficialAudioReport> {
  if (!/^[A-Za-z0-9_-]+$/.test(options.paperId)) {
    throw new MediaAssetError('INVALID_PAPER_ID', 400);
  }
  if (!options.sourceDir || !options.sourceDir.trim()) {
    throw new MediaAssetError('EXPLICIT_SOURCE_DIR_REQUIRED', 400);
  }
  const sourceDir = path.resolve(options.sourceDir);
  const track = findFullTrack(sourceDir);
  if (!track) {
    throw new Error(`LOCAL_AUDIO_NOT_FOUND: ${sourceDir}`);
  }
  const data = fs.readFileSync(track.file);
  if (data.length !== track.size || data.length === 0) {
    throw new Error(`LOCAL_AUDIO_SIZE_MISMATCH: ${track.file}`);
  }
  const sha256 = sha256Buffer(data);
  const mimeType = mimeForAudioFile(track.file);
  const ext = audioExtensionForFile(track.file);

  const paper = await options.db.queryOne<PaperRow>(
    `SELECT paper_id, exam, full_audio_json FROM papers WHERE paper_id = $1`,
    [options.paperId],
  );
  if (!paper) {
    throw new Error(`PAPER_NOT_FOUND: ${options.paperId}`);
  }
  const recorded = parseRecordedAudio(paper.full_audio_json);
  const sourceHashMatched =
    recorded.sourceHash === undefined ? null : recorded.sourceHash === sha256;
  if (recorded.sourceHash !== undefined && recorded.sourceHash !== sha256) {
    throw new Error(
      `LOCAL_AUDIO_SHA256_MISMATCH_RECORDED: paper=${options.paperId} recorded=${recorded.sourceHash} local=${sha256}`,
    );
  }

  const exam = safePathSegment(paper.exam ?? options.paperId.split('-')[0] ?? 'unknown', 'unknown');
  const canonicalKey = `official/${exam}/${options.paperId}/audio/${sha256}.${ext}`;
  const candidateAssetId =
    recorded.assetId && /^[A-Za-z0-9_.:-]{1,160}$/.test(recorded.assetId)
      ? recorded.assetId
      : `${options.paperId}-full-track`;
  const existing = await findOfficialAssetForPaper(options.db, options.paperId, sha256);
  const targetKey =
    existing && existing.bucket === options.store.bucket && existing.objectKey
      ? existing.objectKey
      : canonicalKey;

  let head = await options.store.headObject(targetKey);
  let uploaded = false;
  if (!head || head.size !== data.length) {
    await options.store.putObject(targetKey, data, {
      contentType: mimeType,
      sha256,
      metadata: { paperId: options.paperId, exam },
    });
    uploaded = true;
    head = await options.store.headObject(targetKey);
    if (!head || head.size !== data.length) {
      throw new Error(`ASSET_UPLOAD_VERIFY_HEAD_FAILED: ${targetKey}`);
    }
  }
  const reused = !uploaded;
  let verified = head.sha256 === sha256;
  if (options.verifyObjectHash !== false) {
    const object = await options.store.getObject(targetKey);
    if (!object) throw new Error(`ASSET_UPLOAD_VERIFY_GET_FAILED: ${targetKey}`);
    const actualHash = await sha256Readable(object.stream);
    if (actualHash !== sha256) {
      throw new Error(
        `ASSET_UPLOAD_HASH_MISMATCH: key=${targetKey} expected=${sha256} actual=${actualHash}`,
      );
    }
    verified = true;
  }

  const migrationMetadata = {
    filename: path.basename(track.file),
    sourceHashMatched,
    migration: 'sync-local-sources-to-rustfs',
  };

  let assetId: string;
  let assetCreated: boolean;
  if (existing) {
    assetId = existing.assetId;
    assetCreated = false;
    await options.db.execute(
      `UPDATE media_assets
          SET exam = COALESCE($2::text, exam),
              mime_type = $3,
              size_bytes = $4,
              bucket = $5,
              object_key = $6,
              storage_provider = $7,
              status = 'active',
              ref_count = CASE WHEN status = 'active' THEN ref_count ELSE 1 END,
              metadata_jsonb = metadata_jsonb || $8::jsonb,
              updated_at = NOW(),
              deleted_at = NULL
        WHERE asset_id = $1`,
      [
        assetId,
        paper.exam,
        mimeType,
        data.length,
        options.store.bucket,
        targetKey,
        options.store.provider,
        JSON.stringify(migrationMetadata),
      ],
    );
  } else {
    const registered = await registerMediaAsset(options.db, {
      assetId: candidateAssetId,
      scope: 'official_audio',
      ownerUserId: null,
      paperId: options.paperId,
      exam: paper.exam,
      sha256,
      mimeType,
      sizeBytes: data.length,
      bucket: options.store.bucket,
      objectKey: targetKey,
      storageProvider: options.store.provider,
      metadata: migrationMetadata,
      refCount: 1,
    });
    assetId = registered.asset.assetId;
    assetCreated = registered.created;
  }

  return {
    paperId: options.paperId,
    sourceFile: track.file,
    sha256,
    sizeBytes: data.length,
    mimeType,
    bucket: options.store.bucket,
    objectKey: targetKey,
    assetId,
    uploaded,
    reused,
    verified,
    assetCreated,
    sourceHashMatched,
  };
}
