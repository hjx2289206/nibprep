import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRuntimeDatabase } from '../db/database.js';
import { createAssetRuntime } from '../services/assets/runtime.js';
import { syncOfficialAudioToStore } from '../services/assets/syncOfficialAudio.js';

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
    const paperId = args.get('paper');
    const sourceDir = args.get('source-dir');
    if (!paperId || paperId === 'true' || !sourceDir || sourceDir === 'true') {
      throw new Error(
        'Usage: tsx server/scripts/sync-local-sources-to-rustfs.ts --paper <paperId> --source-dir <explicit-local-dir> [--database-url <runtime-url>] [--skip-verify-hash]',
      );
    }
    const url = args.get('database-url') ?? process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL or --database-url is required (pre-migrated PostgreSQL)');
    const runtime = createAssetRuntime(process.env);
    const store = runtime.store;
    if (!store) {
      throw new Error('ASSET_STORAGE_NOT_CONFIGURED: configure RUSTFS_ENDPOINT/RUSTFS_BUCKET/keys');
    }
    const db = await openRuntimeDatabase(url, { seedDefaultUser: false });
    try {
      const report = await syncOfficialAudioToStore({
        db,
        store,
        paperId,
        sourceDir,
        verifyObjectHash: !args.has('skip-verify-hash'),
      });
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await store.close?.();
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
