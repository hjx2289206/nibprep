import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const UPSTREAM_BASE = 'https://www.wehuster.com/static/cet4';

function parsePaperId(paperId: string): { year: number; mm: string; variant: number; slug: string } {
  const m = /^CET4-(20\d{2})-(0[1-9]|1[0-2])-([123])$/.exec(paperId);
  if (!m) throw new Error(`Invalid CET-4 paperId: ${paperId} (expected CET4-YYYY-MM-V)`);
  const year = Number(m[1]);
  const mm = m[2];
  const variant = Number(m[3]);
  return { year, mm, variant, slug: `cet4_${year}_${mm}_${variant}` };
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function curlHeadStatus(url: string): number {
  try {
    const out = execFileSync(
      'curl',
      ['-sS', '-o', '/dev/null', '-w', '%{http_code}', '-I', '--max-time', '15', '--retry', '2', '-A', 'Mozilla/5.0', url],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return Number(out) || 0;
  } catch {
    return 0;
  }
}

function curlDownload(url: string, dest: string): boolean {
  const tmp = `${dest}.part`;
  try {
    execFileSync(
      'curl',
      ['-fsSL', '--max-time', '120', '--retry', '3', '--retry-delay', '1', '-A', 'Mozilla/5.0', url, '-o', tmp],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const stat = fs.statSync(tmp);
    if (stat.size < 1024) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, dest);
    return true;
  } catch {
    fs.rmSync(tmp, { force: true });
    return false;
  }
}

function isIsoBmffM4a(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(12);
    const n = fs.readSync(fd, buf, 0, 12, 0);
    return n >= 12 && buf.subarray(4, 12).toString('ascii').startsWith('ftyp');
  } finally {
    fs.closeSync(fd);
  }
}

function isMp3(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4);
    const n = fs.readSync(fd, buf, 0, 4, 0);
    if (n < 3) return false;
    if (buf.subarray(0, 3).toString('ascii') === 'ID3') return true;
    return buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
  } finally {
    fs.closeSync(fd);
  }
}

export interface FetchPaperResult {
  paperId: string;
  paperPdf: { ok: boolean; bytes: number; skipped?: boolean; sha256?: string };
  answersPdf: { ok: boolean; bytes: number; skipped?: boolean; sha256?: string };
  audio: {
    status: 'present' | 'downloaded_m4a' | 'transcoded_mp3_to_m4a' | 'unavailable';
    bytes: number;
    httpStatus?: number;
    sha256?: string;
  };
}

export function fetchPaperFromWehuster(paperId: string, root = path.resolve('data/sources')): FetchPaperResult {
  const { slug } = parsePaperId(paperId);
  const dir = path.join(root, paperId);
  fs.mkdirSync(dir, { recursive: true });

  const paperPdfPath = path.join(dir, 'original-paper.pdf');
  const answersPdfPath = path.join(dir, 'original-answers.pdf');
  const m4aPath = path.join(dir, 'full-track.m4a');

  const res: FetchPaperResult = {
    paperId,
    paperPdf: { ok: false, bytes: 0 },
    answersPdf: { ok: false, bytes: 0 },
    audio: { status: 'unavailable', bytes: 0 },
  };

  if (fs.existsSync(paperPdfPath) && fs.statSync(paperPdfPath).size > 1024) {
    res.paperPdf = { ok: true, bytes: fs.statSync(paperPdfPath).size, skipped: true, sha256: sha256File(paperPdfPath) };
  } else {
    const ok = curlDownload(`${UPSTREAM_BASE}/${slug}.pdf`, paperPdfPath);
    if (!ok) throw new Error(`${paperId}: failed to download ${UPSTREAM_BASE}/${slug}.pdf`);
    res.paperPdf = { ok: true, bytes: fs.statSync(paperPdfPath).size, sha256: sha256File(paperPdfPath) };
  }

  if (fs.existsSync(answersPdfPath) && fs.statSync(answersPdfPath).size > 1024) {
    res.answersPdf = { ok: true, bytes: fs.statSync(answersPdfPath).size, skipped: true, sha256: sha256File(answersPdfPath) };
  } else {
    const ok = curlDownload(`${UPSTREAM_BASE}/${slug}_ans.pdf`, answersPdfPath);
    if (!ok) throw new Error(`${paperId}: failed to download ${UPSTREAM_BASE}/${slug}_ans.pdf`);
    res.answersPdf = { ok: true, bytes: fs.statSync(answersPdfPath).size, sha256: sha256File(answersPdfPath) };
  }

  if (fs.existsSync(m4aPath) && fs.statSync(m4aPath).size > 10240) {
    res.audio = { status: 'present', bytes: fs.statSync(m4aPath).size, sha256: sha256File(m4aPath) };
  } else {
    const audioUrl = `${UPSTREAM_BASE}/${slug}.mp3`;
    const status = curlHeadStatus(audioUrl);
    if (status === 200) {
      const rawAudioPath = path.join(dir, 'raw-download.audio');
      const ok = curlDownload(audioUrl, rawAudioPath);
      if (!ok) {
        res.audio = { status: 'unavailable', bytes: 0, httpStatus: status };
      } else if (isIsoBmffM4a(rawAudioPath)) {
        fs.renameSync(rawAudioPath, m4aPath);
        res.audio = {
          status: 'downloaded_m4a',
          bytes: fs.statSync(m4aPath).size,
          httpStatus: 200,
          sha256: sha256File(m4aPath),
        };
      } else if (isMp3(rawAudioPath)) {
        const tmpMp3 = path.join(dir, 'raw-download.mp3');
        fs.renameSync(rawAudioPath, tmpMp3);
        const tmpM4a = path.join(dir, 'full-track.m4a.part');
        try {
          execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '64000', tmpMp3, tmpM4a], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          fs.renameSync(tmpM4a, m4aPath);
        } finally {
          fs.rmSync(tmpMp3, { force: true });
          fs.rmSync(tmpM4a, { force: true });
        }
        res.audio = {
          status: 'transcoded_mp3_to_m4a',
          bytes: fs.statSync(m4aPath).size,
          httpStatus: 200,
          sha256: sha256File(m4aPath),
        };
      } else {
        fs.rmSync(rawAudioPath, { force: true });
        res.audio = { status: 'unavailable', bytes: 0, httpStatus: status };
      }
    } else {
      res.audio = { status: 'unavailable', bytes: 0, httpStatus: status };
    }
  }

  return res;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('fetch-wehuster.ts');
if (isMain) {
  const args = process.argv.slice(2);
  const paperIds: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--paper') {
      for (const p of (args[++i] ?? '').split(',')) if (p.trim()) paperIds.push(p.trim());
    } else if (args[i] && !args[i].startsWith('-')) {
      paperIds.push(args[i]);
    }
  }
  if (!paperIds.length) {
    console.error('Usage: tsx server/scripts/corpus/fetch-wehuster.ts <paperId> [...]');
    process.exit(1);
  }
  for (const id of paperIds) {
    console.log(JSON.stringify(fetchPaperFromWehuster(id)));
  }
}
