import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRuntimeDatabase } from '../db/database.js';
import { createAssetRuntime } from '../services/assets/runtime.js';
import { processAssetCleanupJobs } from '../services/assets/mediaAssets.js';

function parseCliArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args.set(key, next);
      i++;
    } else {
      args.set(key, 'true');
    }
  }
  return args;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    const url = args.get('database-url') ?? process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL or --database-url is required (pre-migrated PostgreSQL)');
    const limitRaw = args.get('limit');
    const limit = limitRaw && limitRaw !== 'true' ? Number(limitRaw) : 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('--limit must be an integer between 1 and 100');
    }
    const runtime = createAssetRuntime(process.env);
    const store = runtime.store;
    if (!store) {
      throw new Error('ASSET_STORAGE_NOT_CONFIGURED: configure RUSTFS_ENDPOINT/RUSTFS_BUCKET/keys');
    }
    const db = await openRuntimeDatabase(url, { seedDefaultUser: false });
    try {
      const result = await processAssetCleanupJobs(db, { store, limit });
      console.log(JSON.stringify(result, null, 2));
      if (result.results.some((item) => item.status !== 'succeeded')) process.exitCode = 1;
    } finally {
      await store.close?.();
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
