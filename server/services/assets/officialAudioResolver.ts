import type { DbClient } from '../../db/database.js';
import {
  mimeForAudioFile,
  officialAudio,
  trackHashAsync,
} from '../officialAudio.js';
import { loadAssetStoreConfig } from './config.js';
import { findOfficialAssetForPaper, type MediaAssetRecord } from './mediaAssets.js';
import { createAssetStore, type AssetStore } from './storage.js';

export interface OfficialAudioRemote {
  asset: MediaAssetRecord;
  store: AssetStore;
}

export interface ResolvedOfficialAudio {
  paperId: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  source: 'local' | 'rustfs';
  localFile?: string;
  remote?: OfficialAudioRemote;
}

interface PaperAudioRow {
  paper_id: string;
  exam: string | null;
  full_audio_json: unknown;
}

function parseRecordedAudioJson(raw: unknown): { sourceHash?: string; assetId?: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    return {
      sourceHash: typeof record.sourceHash === 'string' ? record.sourceHash : undefined,
      assetId: typeof record.assetId === 'string' ? record.assetId : undefined,
    };
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return parseRecordedAudioJson(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Resolves the bytes for a complete official track:
 * - a local read-only cold copy is still used for legacy validation/hash;
 * - if RustFS is configured and an active registered asset matches the local
 *   hash, RustFS becomes primary with local fallback;
 * - remote-only playback is allowed when the recorded sourceHash matches the
 *   registered asset (or a migration explicitly registered it without one).
 */
export async function resolveOfficialAudioTrack(
  paperId: string,
  options: {
    db?: DbClient;
    env?: NodeJS.ProcessEnv;
    store?: AssetStore | null;
  } = {},
): Promise<ResolvedOfficialAudio | null> {
  if (!/^[A-Za-z0-9_-]+$/.test(paperId)) return null;
  const env = options.env ?? process.env;
  const local = officialAudio(paperId, env);
  const localHash = local ? await trackHashAsync(local) : null;

  let asset: MediaAssetRecord | null = null;
  let expectedHash: string | undefined;
  let paperExists = false;
  if (options.db) {
    const paper = await options.db.queryOne<PaperAudioRow>(
      `SELECT paper_id, exam, full_audio_json FROM papers WHERE paper_id = $1`,
      [paperId],
    );
    paperExists = Boolean(paper);
    if (paper) {
      const recorded = parseRecordedAudioJson(paper.full_audio_json);
      expectedHash = recorded.sourceHash;
      if (localHash) {
        // Never prefer a remote object that does not match the verified local bytes.
        asset = await findOfficialAssetForPaper(options.db, paperId, localHash);
      } else {
        asset = await findOfficialAssetForPaper(options.db, paperId, expectedHash);
      }
    }
  }

  if (asset && asset.sha256 && expectedHash && !localHash && asset.sha256 !== expectedHash) {
    asset = null;
  }
  if (!local && !paperExists) {
    // Keep legacy behavior for unknown paper ids: no DB row and no local file.
    return null;
  }

  let store = options.store;
  if (store === undefined) {
    const config = loadAssetStoreConfig(env);
    store = createAssetStore(config);
  }

  const remoteEligible =
    Boolean(
      asset &&
        store &&
        asset.storageProvider === store.provider &&
        asset.bucket === store.bucket,
    ) &&
    (!local || (asset!.sha256 === localHash && asset!.sizeBytes === local!.size));

  if (asset && remoteEligible && store) {
    return {
      paperId,
      sha256: localHash ?? asset.sha256,
      sizeBytes: local ? local.size : asset.sizeBytes,
      mimeType: asset.mimeType || (local ? mimeForAudioFile(local.file) : 'audio/mp4'),
      source: 'rustfs',
      localFile: local?.file,
      remote: { asset, store },
    };
  }

  if (local && localHash) {
    return {
      paperId,
      sha256: localHash,
      sizeBytes: local.size,
      mimeType: mimeForAudioFile(local.file),
      source: 'local',
      localFile: local.file,
    };
  }

  return null;
}
