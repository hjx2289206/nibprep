import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export interface SqliteSnapshotInfo {
  sourcePath: string;
  snapshotPath: string;
  sha256: string;
  bytes: number;
  createdAt: string;
  integrity: string;
}

export function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Creates a sealed, read-only, consistent SQLite snapshot without touching the
 * source database. The target path must not already exist.
 */
export function createReadonlySqliteSnapshot(
  sourcePath: string,
  outputPath: string,
): SqliteSnapshotInfo {
  const resolvedSource = path.resolve(sourcePath);
  const resolvedOutput = path.resolve(outputPath);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`SQLITE_SOURCE_NOT_FOUND: ${resolvedSource}`);
  }
  if (resolvedSource === resolvedOutput) {
    throw new Error('SNAPSHOT_OUTPUT_MUST_DIFFER_FROM_SOURCE');
  }
  if (fs.existsSync(resolvedOutput)) {
    throw new Error(`SNAPSHOT_TARGET_EXISTS: ${resolvedOutput}`);
  }
  const sourceBeforeHash = hashFileSha256(resolvedSource);

  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const sqlite = new DatabaseSync(resolvedSource, { readOnly: true });
  try {
    sqlite.exec('PRAGMA busy_timeout = 5000;');
    const escapedTarget = resolvedOutput.replace(/'/g, "''");
    sqlite.exec(`VACUUM INTO '${escapedTarget}'`);
  } finally {
    sqlite.close();
  }

  const sourceAfterHash = hashFileSha256(resolvedSource);
  if (sourceBeforeHash !== sourceAfterHash) {
    throw new Error('SQLITE_SOURCE_CHANGED_DURING_SNAPSHOT');
  }

  const snapshot = new DatabaseSync(resolvedOutput, { readOnly: true });
  let integrity = 'unknown';
  try {
    const row = snapshot.prepare('PRAGMA integrity_check').get();
    if (row && typeof row === 'object' && 'integrity_check' in row) {
      integrity = String(row.integrity_check ?? 'unknown');
    }
  } finally {
    snapshot.close();
  }
  if (integrity !== 'ok') {
    throw new Error(`SQLITE_SNAPSHOT_INTEGRITY_FAILED: ${integrity}`);
  }

  fs.chmodSync(resolvedOutput, 0o444);
  const sha256 = hashFileSha256(resolvedOutput);
  const bytes = fs.statSync(resolvedOutput).size;
  return {
    sourcePath: resolvedSource,
    snapshotPath: resolvedOutput,
    sha256,
    bytes,
    createdAt: new Date().toISOString(),
    integrity,
  };
}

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
    const source = args.get('source');
    const out = args.get('out');
    if (!source || source === 'true' || !out || out === 'true') {
      throw new Error(
        'Usage: tsx server/scripts/sqlite-snapshot.ts --source <sqlite> --out <snapshot.sqlite> (both paths are required; no default database path)',
      );
    }
    const info = createReadonlySqliteSnapshot(source, out);
    console.log(JSON.stringify(info, null, 2));
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
