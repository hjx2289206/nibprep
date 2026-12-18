import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The five additional 2025 CET4 papers owned by the corpus expansion. */
export const NEW_PAPER_IDS = [
  'CET4-2025-06-1',
  'CET4-2025-06-2',
  'CET4-2025-06-3',
  'CET4-2025-12-2',
  'CET4-2025-12-3',
] as const;

export type NewPaperId = (typeof NEW_PAPER_IDS)[number];

function supportDir() {
  return path.resolve('data/sources');
}

function swiftTool() {
  return path.resolve('server/scripts/corpus/lib/pdf-layout.swift');
}

export function extractLayout(paperId: string, sourcesRoot = supportDir()) {
  const pdf = path.join(sourcesRoot, paperId, 'original-paper.pdf');
  if (!fs.existsSync(pdf)) throw new Error(`Missing source PDF: ${pdf}`);
  const out = path.join(sourcesRoot, paperId, 'paper-layout.json');
  execFileSync('swift', [swiftTool(), pdf, out], { stdio: ['ignore', 'pipe', 'pipe'] });
  const pages = JSON.parse(fs.readFileSync(out, 'utf8')) as unknown[];
  return { paperId, pdf, out, pages: pages.length };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('extract-layout.ts');
if (isMain) {
  const only = process.argv.slice(2);
  const ids = only.length ? only : [...NEW_PAPER_IDS];
  for (const id of ids) console.log(JSON.stringify(extractLayout(id)));
}
