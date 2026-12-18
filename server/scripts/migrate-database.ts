import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, verifyDemoNamespaceReady } from '../db/database.js';
import { listKnownMigrationNames } from '../db/migrations.js';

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

/**
 * Runs numbered schema migrations using an explicit migrator connection. Never
 * falls back to runtime DATABASE_URL; API/worker runtime accounts stay DDL-free.
 */
export async function runDatabaseMigrations(
  url: string,
): Promise<{ ok: true; migrations: string[]; demoReady: boolean }> {
  const db = await openDatabase(url, { migrate: true, seedDefaultUser: false });
  try {
    await db.query('SELECT 1 AS ok');
    const demo = await verifyDemoNamespaceReady(db);
    if (!demo.ok) {
      throw new Error(
        `DEMO_NAMESPACE_NOT_READY: missingMigrations=${demo.missingMigrations.join(',') || 'none'} checksum=${demo.checksumMismatches.join(',') || 'none'} missingTables=${demo.missingTables.join(',') || 'none'}`,
      );
    }
    return { ok: true, migrations: listKnownMigrationNames(), demoReady: demo.ok };
  } finally {
    await db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    const explicitUrl = args.get('database-url');
    const url =
      explicitUrl && explicitUrl !== 'true'
        ? explicitUrl
        : process.env.MIGRATOR_DATABASE_URL?.trim();
    if (!url) {
      throw new Error(
        'MIGRATOR_DATABASE_URL or --database-url <migrator-url> is required; runtime DATABASE_URL is intentionally not used for migrations',
      );
    }
    const report = await runDatabaseMigrations(url);
    console.log(JSON.stringify(report, null, 2));
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
