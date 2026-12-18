import path from 'node:path';

export type AssetStoreMode = 'rustfs' | 'local' | 'disabled';

export interface RustFsConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  forcePathStyle: boolean;
}

export interface AssetStoreConfig {
  mode: AssetStoreMode;
  bucket: string;
  maxUploadBytes: number;
  rustfs?: RustFsConfig;
  localDir?: string;
}

const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function firstNonEmpty(env: NodeJS.ProcessEnv, names: string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return '';
}

/**
 * Asset storage configuration:
 * - RustFS/S3 when RUSTFS_ENDPOINT + bucket + credentials are set (production).
 * - Local files only when ASSET_LOCAL_DIR is explicitly configured (tests/dev).
 * - Disabled otherwise; official audio still falls back to the local read-only
 *   source directory, while private upload routes return 503 instead of
 *   silently writing unencrypted uploads to an implicit path.
 */
export function loadAssetStoreConfig(env: NodeJS.ProcessEnv = process.env): AssetStoreConfig {
  const maxUploadBytes = positiveInt(env.ASSET_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES);
  const endpoint = firstNonEmpty(env, ['RUSTFS_ENDPOINT']);
  const bucket = firstNonEmpty(env, ['RUSTFS_BUCKET']);
  const accessKeyId = firstNonEmpty(env, ['RUSTFS_ACCESS_KEY', 'RUSTFS_ACCESS_KEY_ID']);
  const secretAccessKey = firstNonEmpty(env, ['RUSTFS_SECRET_KEY', 'RUSTFS_SECRET_ACCESS_KEY']);

  const anyRustFs = Boolean(endpoint || bucket || accessKeyId || secretAccessKey);
  if (anyRustFs) {
    const missing: string[] = [];
    if (!endpoint) missing.push('RUSTFS_ENDPOINT');
    if (!bucket) missing.push('RUSTFS_BUCKET');
    if (!accessKeyId) missing.push('RUSTFS_ACCESS_KEY');
    if (!secretAccessKey) missing.push('RUSTFS_SECRET_KEY');
    if (missing.length > 0) {
      throw new Error(`RUSTFS_CONFIG_INCOMPLETE: missing ${missing.join(', ')}`);
    }
    return {
      mode: 'rustfs',
      bucket,
      maxUploadBytes,
      rustfs: {
        endpoint,
        region: firstNonEmpty(env, ['RUSTFS_REGION']) || 'us-east-1',
        accessKeyId,
        secretAccessKey,
        bucket,
        forcePathStyle: env.RUSTFS_FORCE_PATH_STYLE !== '0',
      },
    };
  }

  const localDir = env.ASSET_LOCAL_DIR?.trim();
  if (localDir) {
    return {
      mode: 'local',
      bucket: env.ASSET_LOCAL_BUCKET?.trim() || 'local-assets',
      maxUploadBytes,
      localDir: path.resolve(localDir),
    };
  }

  return {
    mode: 'disabled',
    bucket: env.ASSET_LOCAL_BUCKET?.trim() || 'unconfigured-assets',
    maxUploadBytes,
  };
}
