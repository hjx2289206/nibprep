import type { DbClient } from '../../db/database.js';
import { verifySchemaReady } from '../../db/database.js';
import { createAssetRuntime, type AssetRuntime } from './runtime.js';

export interface AssetHealthReport {
  ok: boolean;
  mode: 'rustfs' | 'local' | 'disabled';
  provider: string | null;
  bucket: string | null;
  localOfficialFallback: boolean;
  error?: string;
}

export interface AssetsReadinessReport {
  ok: boolean;
  database: {
    ok: boolean;
    latencyMs: number;
    schemaReady: boolean;
    missingMigrations: string[];
    checksumMismatches: string[];
    missingTables: string[];
    error?: string;
  };
  storage: AssetHealthReport;
}

export async function checkAssetStorageHealth(
  env: NodeJS.ProcessEnv = process.env,
  runtime?: AssetRuntime,
): Promise<AssetHealthReport> {
  let activeRuntime: AssetRuntime;
  try {
    activeRuntime = runtime ?? createAssetRuntime(env);
  } catch (error) {
    return {
      ok: false,
      mode: 'disabled',
      provider: null,
      bucket: null,
      localOfficialFallback: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!activeRuntime.store) {
    return {
      ok: activeRuntime.config.mode === 'disabled',
      mode: activeRuntime.config.mode,
      provider: null,
      bucket: null,
      localOfficialFallback: true,
      ...(activeRuntime.config.mode === 'disabled'
        ? { error: 'private_asset_storage_disabled' }
        : {}),
    };
  }
  const checked = activeRuntime.store.checkBucket
    ? await activeRuntime.store.checkBucket()
    : { ok: true };
  return {
    ok: checked.ok,
    mode: activeRuntime.config.mode,
    provider: activeRuntime.store.provider,
    bucket: activeRuntime.store.bucket,
    localOfficialFallback: true,
    ...(checked.error ? { error: checked.error } : {}),
  };
}

export async function checkAssetsReadiness(
  db: DbClient,
  env: NodeJS.ProcessEnv = process.env,
  runtime?: AssetRuntime,
): Promise<AssetsReadinessReport> {
  const started = Date.now();
  let database: AssetsReadinessReport['database'];
  try {
    const schema = await verifySchemaReady(db);
    database = {
      ok: schema.ok,
      latencyMs: Date.now() - started,
      schemaReady: schema.ok,
      missingMigrations: schema.missingMigrations,
      checksumMismatches: schema.checksumMismatches,
      missingTables: schema.schema.missing,
    };
  } catch (error) {
    database = {
      ok: false,
      latencyMs: Date.now() - started,
      schemaReady: false,
      missingMigrations: [],
      checksumMismatches: [],
      missingTables: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const storage = await checkAssetStorageHealth(env, runtime);
  return {
    ok: database.ok && storage.ok,
    database,
    storage,
  };
}
