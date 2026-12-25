import fs from 'node:fs';
import path from 'node:path';
import type {
  LayoutLine,
  LayoutPage,
  ParsedCarefulReadingPassage,
  ParsedOption,
  ParsedPaper,
  ParsedParagraph,
  ParsedParagraphMatch,
  ParsedQuestion,
  ParsedTranslation,
  ParsedWordBank,
  ParsedWriting,
  PaperId,
} from './types.js';

const VARIANT_CN: Record<number, string> = { 1: '第一套', 2: '第二套', 3: '第三套' };

const KNOWN_CET4_DATES: Record<string, string> = {
  '2019-06': '2019-06-15',
  '2019-12': '2019-12-14',
  '2020-07': '2020-07-11',
  '2020-09': '2020-09-19',
  '2020-12': '2020-12-12',
  '2021-06': '2021-06-12',
  '2021-12': '2021-12-18',
  '2022-06': '2022-06-11',
  '2022-09': '2022-09-17',
  '2022-12': '2022-12-10',
  '2023-03': '2023-03-11',
  '2023-06': '2023-06-17',
  '2023-12': '2023-12-16',
  '2024-06': '2024-06-15',
  '2024-12': '2024-12-14',
  '2025-06': '2025-06-14',
  '2025-12': '2025-12-13',
  '2026-06': '2026-06-13',
};

function resolveExamDate(year: number, mm: string): string {
  return KNOWN_CET4_DATES[`${year}-${mm}`] ?? `${year}-${mm}-15`;
}

function clean(s: string): string {
  return s
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

function joinEnglish(lines: string[]): string {
  let out = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!out) out = line;
    else if (out.endsWith('-') && /^[a-z]/.test(line)) out += line;
    else out += ' ' + line;
  }
  return clean(out);
}

function joinChinese(lines: string[]): string {
  return lines
    .map((l) => l.trim())
    .filter(Boolean)
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/([\u4e00-\u9fff，。；：！？、“”（）])\s+(?=[\u4e00-\u9fff，。；：！？、“”（）])/g, '$1')
    .trim();
}

interface LayoutRow {
  page: number;
  y: number;
  x: number;
  xEnd: number;
  text: string;
}

export function groupLayoutRows(pages: LayoutPage[]): LayoutRow[] {
  const rows: LayoutRow[] = [];
  for (const page of pages) {
    const rawRows: Array<{ y: number; parts: LayoutLine[] }> = [];
    for (const line of page.lines) {
      const cleanedLine = line.x < 10
        ? { ...line, text: line.text.replace(/^[“”"‘’'\s]+/, '') }
        : line;
      if (!cleanedLine.text.trim()) continue;
      const hit = rawRows.find((r) => Math.abs(r.y - cleanedLine.y) < 1.5);
      if (hit) hit.parts.push(cleanedLine);
      else rawRows.push({ y: cleanedLine.y, parts: [cleanedLine] });
    }
    rawRows.sort((a, b) => b.y - a.y);
    for (const r of rawRows) {
      const parts = [...r.parts].sort((a, b) => a.x - b.x);
      const text = clean(parts.map((p) => p.text).join(' '));
      if (!text) continue;
      const last = parts[parts.length - 1];
      rows.push({ page: page.page, y: r.y, x: parts[0].x, xEnd: last.x + last.w, text });
    }
  }
  return rows;
}

function findRowIndex(rows: LayoutRow[], re: RegExp, from = 0): number {
  for (let i = from; i < rows.length; i++) if (re.test(rows[i].text)) return i;
  return -1;
}

function pageOf(rows: LayoutRow[], from: number, to: number): number {
  return rows[Math.min(from, Math.max(0, to - 1))]?.page ?? 1;
}

function locator(minPage: number, maxPage = minPage): string {
  return minPage === maxPage
    ? `original-paper.pdf#p${minPage}`
    : `original-paper.pdf#p${minPage}-p${maxPage}`;
}

export function splitQuestionBody(body: string): { stem: string; options: ParsedOption[] } {
  const re = /(?:^|\s)([A-D])\)\s*/g;
  const matches: Array<{ key: string; start: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    matches.push({ key: m[1], start: m.index, contentStart: re.lastIndex });
  }
  if (matches.length === 0) return { stem: clean(body), options: [] };
  const stem = clean(body.slice(0, matches[0].start));
  const byKey = new Map<string, string>();
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].start : body.length;
    const text = clean(body.slice(cur.contentStart, end));
    if (byKey.has(cur.key)) {
      // Repeated option label means the regex matched inside prose; keep the first complete option list.
      continue;
    }
    byKey.set(cur.key, text);
  }
  const options = (['A', 'B', 'C', 'D'] as const)
    .filter((k) => byKey.has(k))
    .map((k) => ({ key: k, text: byKey.get(k)! }));
  return { stem, options };
}

function parseNumberedQuestions(
  rows: LayoutRow[],
  range: [number, number],
  includeStem: boolean,
): ParsedQuestion[] {
  const byNo = new Map<number, { bodyParts: string[]; pages: number[] }>();
  let current: number | null = null;
  let inDirections = false;

  const flush = () => {
    current = null;
  };

  for (const row of rows) {
    const t = row.text;
    if (/^Part (I|II|III|IV)\b/.test(t) || /^Section [ABC]\b/.test(t)) {
      flush();
      inDirections = false;
      continue;
    }
    if (/^Directions:/.test(t)) {
      flush();
      inDirections = true;
      continue;
    }
    if (/^Questions \d+/.test(t)) {
      flush();
      inDirections = false;
      continue;
    }
    if (/^(Passage (One|Two|Three)|Conversation (One|Two)|News Report (One|Two|Three))$/.test(t)) {
      flush();
      inDirections = false;
      continue;
    }
    const q = /^(\d{1,2})\s*(?:[.．]\s*|\s+(?=[A-Z]))(.*)$/.exec(t);
    if (q) {
      const no = Number(q[1]);
      if (no >= range[0] && no <= range[1]) {
        current = no;
        inDirections = false;
        const entry = byNo.get(no) ?? { bodyParts: [], pages: [] };
        entry.bodyParts.push(q[2]);
        entry.pages.push(row.page);
        byNo.set(no, entry);
        continue;
      }
      // A question number outside this range closes any open block.
      if (current !== null) flush();
    }
    if (inDirections) continue;
    if (current !== null) {
      const entry = byNo.get(current)!;
      entry.bodyParts.push(t);
      entry.pages.push(row.page);
    }
  }

  const out: ParsedQuestion[] = [];
  for (let no = range[0]; no <= range[1]; no++) {
    const entry = byNo.get(no);
    if (!entry) throw new Error(`Missing parsed question ${no} in range ${range[0]}-${range[1]}`);
    const raw = entry.bodyParts.join(' ');
    const { stem, options } = splitQuestionBody(raw);
    const minP = Math.min(...entry.pages);
    const maxP = Math.max(...entry.pages);
    out.push({
      printedNo: no,
      stem: includeStem ? stem : '',
      options,
      sourceLocator: locator(minP, maxP),
    });
  }
  return out;
}

function splitSentences(text: string): string[] {
  const normalized = clean(text);
  if (!normalized) return [];
  const out: string[] = [];
  let buf = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    buf += ch;
    if (ch === '.' || ch === '!' || ch === '?') {
      // Consume trailing closing quotes/brackets.
      let j = i + 1;
      while (j < normalized.length && /[”’"')\]]/.test(normalized[j])) {
        buf += normalized[j];
        j++;
      }
      const rest = normalized.slice(j);
      const next = rest.match(/^\s+([A-Z“"‘'(])/);
      const lastWord = buf.slice(0, -1).match(/([A-Za-z.]+)$/)?.[1] ?? '';
      const isAbbrev =
        /^(Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|U\.S|U\.K|B\.C|A\.D|No|Co)$/i.test(lastWord) ||
        /^[A-Z]$/.test(lastWord);
      i = j - 1;
      if (next && !isAbbrev) {
        out.push(buf.trim());
        buf = '';
      }
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.length ? out : [normalized];
}

function makeParagraphs(
  rows: LayoutRow[],
  prefix: string,
  opts: { startIndentMin?: number; stripLabel?: boolean } = {},
): ParsedParagraph[] {
  const paragraphs: string[] = [];
  const startIndentMin = opts.startIndentMin ?? 40;
  let prevRow: LayoutRow | null = null;
  for (const row of rows) {
    const hasGap = prevRow !== null && prevRow.page === row.page && prevRow.y - row.y >= 18;
    if (paragraphs.length === 0 || row.x >= startIndentMin || hasGap) {
      paragraphs.push(row.text);
    } else {
      const prev = paragraphs[paragraphs.length - 1];
      if (prev.endsWith('-') && /^[a-z]/.test(row.text)) paragraphs[paragraphs.length - 1] += row.text;
      else paragraphs[paragraphs.length - 1] += ' ' + row.text;
    }
    prevRow = row;
  }
  return paragraphs
    .map((p, idx) => {
      const text = clean(p);
      return {
        id: `${prefix}${idx + 1}`,
        label: String(idx + 1),
        sentences: splitSentences(text).map((s, si) => ({ id: `${prefix}${idx + 1}.${si + 1}`, text: s })),
      };
    })
    .filter((p) => p.sentences.length > 0);
}

function parseWriting(rows: LayoutRow[], paperId: PaperId, examYear: number, month: number, variant: 1 | 2 | 3): ParsedWriting {
  const start = findRowIndex(rows, /^Part I Writing\b/);
  const end = findRowIndex(rows, /^Part (II|III)\b/, start + 1);
  if (start < 0 || end < 0) throw new Error('Writing section boundaries not found');
  const bodyRows = rows.slice(start + 1, end);
  let dirIdx = bodyRows.findIndex((r) => /^Directions?:?/.test(r.text));
  if (dirIdx < 0) dirIdx = 0;
  const dirLines = bodyRows.slice(dirIdx).map((r) => r.text.replace(/^Directions:\s*/i, ''));
  const directions = joinEnglish(dirLines);
  const wc = /at least\s+(\d+)\s+words?\s+but\s+no more than\s+(\d+)\s+words?/i.exec(directions);
  const itemId = `${paperId}-0W`;
  const materialId = `${paperId}-W`;
  return {
    itemId,
    materialId,
    type: 'cet_essay',
    sourceLocator: locator(rows[start].page, rows[end - 1].page),
    title: `${examYear}年${month}月大学英语四级${VARIANT_CN[variant]} · Part I Writing`,
    directions,
    requiredPoints: [],
    wordCountMin: wc ? Number(wc[1]) : 120,
    wordCountMax: wc ? Number(wc[2]) : 180,
    transcriptionState: 'draft',
    keyState: 'draft',
    evidenceState: 'draft',
    missingFields: ['required_points', 'reference_essay'],
  };
}

function parseWordBank(rows: LayoutRow[], partIII: number, paperId: PaperId, examYear: number, month: number, variant: number): {
  material: ParsedWordBank;
  itemNos: number[];
  passagePages: [number, number];
} {
  const secA = findRowIndex(rows, /^Section A$/, partIII + 1);
  const secB = findRowIndex(rows, /^Section B$/, secA + 1);
  if (secA < 0 || secB < 0) throw new Error('Word bank section boundaries not found');
  const block = rows.slice(secA + 1, secB);
  const firstOptionIdx = block.findIndex((r) => /^[A-O]\)\s+[A-Za-z]/.test(r.text));
  if (firstOptionIdx < 0) throw new Error('Word bank option list not found');

  // Passage rows come after the Directions block (ends with "more than once.").
  const dirEndIdx = block.findIndex((r, i) => i < firstOptionIdx && /more than once\.?$/i.test(r.text));
  let passageStart = dirEndIdx >= 0 ? dirEndIdx + 1 : -1;
  if (passageStart < 0 || passageStart >= firstOptionIdx) {
    passageStart = block.findIndex((r, i) => i < firstOptionIdx && r.x >= 40 && !/^Directions:/.test(r.text) && r.text.length > 40);
  }
  if (passageStart < 0) passageStart = block.findIndex((r) => r.x >= 40 && r.x < 55);
  const passageRows = block.slice(passageStart, firstOptionIdx);

  // Group wrapped lines into paragraphs using the first-line indent OR a clear vertical gap.
  const paras: string[] = [];
  let prevY = -1;
  let prevPage = -1;
  for (const row of passageRows) {
    const newByGap = prevPage === row.page && prevY > 0 && prevY - row.y >= 18;
    const newByIndent = row.x >= 50;
    if (paras.length === 0 || newByIndent || newByGap) paras.push(row.text);
    else {
      const prev = paras[paras.length - 1];
      if (prev.endsWith('-') && /^[a-z]/.test(row.text)) paras[paras.length - 1] += row.text;
      else paras[paras.length - 1] += ' ' + row.text;
    }
    prevY = row.y;
    prevPage = row.page;
  }
  const paragraphs = paras.map((p) =>
    clean(p).replace(/_{2,}\s*(\d{1,2})\s*_{2,}/g, '___$1___'),
  );
  for (let no = 26; no <= 35; no++) {
    const marker = `___${no}___`;
    if (!paragraphs.some((p) => p.includes(marker))) throw new Error(`Blank ${no} not found in word bank passage`);
  }
  const optionRows = block.slice(firstOptionIdx);
  const wordMap = new Map<string, string>();
  for (const r of optionRows) {
    const re = /(?:^|\s)([A-O])\)\s+([A-Za-z][A-Za-z-]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(r.text))) {
      if (!wordMap.has(m[1])) wordMap.set(m[1], m[2]);
    }
  }
  const wordBank: string[] = [];
  for (const letter of 'ABCDEFGHIJKLMNO') {
    const w = wordMap.get(letter);
    if (!w) throw new Error(`Word bank option ${letter} missing`);
    wordBank.push(`${letter}) ${w}`);
  }
  const materialId = `${paperId}-A`;
  const firstPage = passageRows[0]?.page ?? 1;
  const lastPage = passageRows[passageRows.length - 1]?.page ?? firstPage;
  return {
    material: {
      materialId,
      sourceLocator: locator(firstPage, lastPage),
      title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Section A 选词填空`,
      paragraphs,
      wordBank,
    },
    itemNos: Array.from({ length: 10 }, (_, i) => 26 + i),
    passagePages: [firstPage, lastPage],
  };
}

function parseParagraphMatch(rows: LayoutRow[], partIII: number, paperId: PaperId, examYear: number, month: number, variant: number): {
  material: ParsedParagraphMatch;
  items: ParsedQuestion[];
  pages: number[];
} {
  const secB = findRowIndex(rows, /^Section B$/, partIII + 1);
  const secC = findRowIndex(rows, /^Section C$/, secB + 1);
  if (secB < 0 || secC < 0) throw new Error('Paragraph match section boundaries not found');
  const block = rows.slice(secB + 1, secC);

  // Skip Directions block; title row follows it.
  const dirEnd = block.findIndex((r) => /on Answer Sheet 2\.?$/.test(r.text));
  let cursor = dirEnd >= 0 ? dirEnd + 1 : 0;
  // Title is the row before the first paragraph label A).
  while (cursor < block.length && !/^A\)\s+/.test(block[cursor].text)) cursor++;
  if (cursor === 0 || cursor >= block.length) throw new Error('Paragraph match title/paragraph A not found');
  const title = clean(block[cursor - 1].text);
  const paraStart = cursor;

  const paras = new Map<string, string[]>();
  let currentLabel: string | null = null;
  let statementStart = -1;
  for (let i = paraStart; i < block.length; i++) {
    const r = block[i];
    const stmt = /^(3[6-9]|4[0-5])\s*(?:[.．]\s*|\s+(?=[A-Z]))/.exec(r.text);
    if (stmt) {
      statementStart = i;
      break;
    }
    const label = /^([A-Z])\)\s+(.*)$/.exec(r.text);
    if (label) {
      currentLabel = label[1];
      paras.set(currentLabel, [label[2]]);
    } else if (currentLabel) {
      const arr = paras.get(currentLabel)!;
      const prev = arr[arr.length - 1];
      if (prev.endsWith('-') && /^[a-z]/.test(r.text)) arr[arr.length - 1] += r.text;
      else arr[arr.length - 1] += ' ' + r.text;
    }
  }
  if (statementStart < 0) throw new Error('Paragraph match statements 36-45 not found');
  const labels = [...paras.keys()];
  if (labels.length < 10) throw new Error(`Paragraph match expected >=10 paragraphs, got ${labels.length}`);
  const paragraphs: ParsedParagraph[] = labels
    .sort()
    .map((label) => {
      const text = clean(paras.get(label)!.join(' '));
      return {
        id: label,
        label,
        sentences: splitSentences(text).map((s, i) => ({ id: `${label}.${i + 1}`, text: s })),
      };
    });

  const statementRows = block.slice(statementStart);
  const items: ParsedQuestion[] = [];
  for (let no = 36; no <= 45; no++) {
    const stmtRe = new RegExp(`^${no}\\s*(?:[.．]\\s*|\\s+(?=[A-Z]))`);
    const entry = statementRows.find((r) => stmtRe.test(r.text));
    if (!entry) throw new Error(`Statement ${no} missing`);
    const idx = statementRows.indexOf(entry);
    const parts = [entry.text.replace(stmtRe, '')];
    for (let j = idx + 1; j < statementRows.length; j++) {
      if (/^(3[6-9]|4[0-5])\s*(?:[.．]\s*|\s+(?=[A-Z]))/.test(statementRows[j].text)) break;
      parts.push(statementRows[j].text);
    }
    items.push({
      printedNo: no,
      stem: joinEnglish(parts),
      options: [],
      sourceLocator: locator(entry.page),
    });
  }
  const firstPage = block[paraStart]?.page ?? 1;
  const lastPage = block[statementRows.length - 1]?.page ?? firstPage;
  return {
    material: {
      materialId: `${paperId}-B`,
      sourceLocator: locator(firstPage, lastPage),
      title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Section B 段落匹配（${title}）`,
      paragraphs,
    },
    items,
    pages: [firstPage, lastPage],
  };
}

function parseCarefulReading(rows: LayoutRow[], partIII: number, paperId: PaperId, examYear: number, month: number, variant: number): {
  passages: ParsedCarefulReadingPassage[];
  items: ParsedQuestion[];
} {
  const secC = findRowIndex(rows, /^Section C$/, partIII + 1);
  const partIV = findRowIndex(rows, /^Part IV Translation\b/, secC + 1);
  if (secC < 0 || partIV < 0) throw new Error('Careful reading boundaries not found');
  const block = rows.slice(secC + 1, partIV);
  const passages: ParsedCarefulReadingPassage[] = [];
  const allItems: ParsedQuestion[] = [];

  for (const [idx, heading] of ['Passage One', 'Passage Two'].entries()) {
    const headingIdx = block.findIndex((r) => r.text === heading);
    if (headingIdx < 0) throw new Error(`${heading} not found`);
    const qStartNo = idx === 0 ? 46 : 51;
    const qEndNo = idx === 0 ? 50 : 55;
    const nextHeadingIdx = idx === 0 ? block.findIndex((r) => r.text === 'Passage Two') : block.length;
    const region = block.slice(headingIdx + 1, nextHeadingIdx);
    const qStartIdx = region.findIndex((r) => new RegExp(`^(${qStartNo}|${qStartNo + 1}|${qStartNo + 2})\\s*(?:[.．]|\\s+(?=[A-Z]))`).test(r.text));
    if (qStartIdx < 0) throw new Error(`Questions ${qStartNo}-${qEndNo} not found`);
    let passageRows = region.slice(0, qStartIdx).filter((r) => !/^Questions \d+/.test(r.text) && !/^Directions:/.test(r.text));
    const paragraphs = makeParagraphs(passageRows, 'P', { startIndentMin: 40 });
    const firstPage = passageRows[0]?.page ?? 1;
    const lastPage = passageRows[passageRows.length - 1]?.page ?? firstPage;
    passages.push({
      materialId: `${paperId}-C${idx + 1}`,
      sourceLocator: locator(firstPage, lastPage),
      title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Section C 仔细阅读 Passage ${idx === 0 ? 'One' : 'Two'}`,
      paragraphs,
    });
    const questionRows = region.slice(qStartIdx);
    const items = parseNumberedQuestions(questionRows, [qStartNo, qEndNo], true);
    allItems.push(...items);
  }
  return { passages, items: allItems };
}

function parseTranslation(
  rows: LayoutRow[],
  paperId: PaperId,
  examYear: number,
  month: number,
  variant: 1 | 2 | 3,
  keysPage: number | null,
): ParsedTranslation {
  const partIV = findRowIndex(rows, /^Part IV Translation\b/);
  if (partIV < 0) throw new Error('Translation section not found');
  let end = findRowIndex(rows, /^KEYS$/, partIV + 1);
  if (end < 0 && keysPage !== null) end = rows.findIndex((r, i) => i > partIV && r.page === keysPage);
  const block = rows.slice(partIV + 1, end < 0 ? rows.length : end);
  const dirIdx = block.findIndex((r) => /^Directions:/.test(r.text));
  if (dirIdx < 0) throw new Error('Translation directions not found');
  let start = dirIdx;
  // Directions occupy consecutive rows; translation starts at the first row containing CJK characters.
  while (start < block.length && !/[\u4e00-\u9fff]/.test(block[start].text)) start++;
  if (start >= block.length) throw new Error('Translation Chinese passage not found');
  // Avoid picking up the Directions line's Chinese mention if any; it is English-only here.
  const chineseRows = block.slice(start);
  const chinese = joinChinese(chineseRows.map((r) => r.text));
  const firstP = chineseRows[0].page;
  const lastP = chineseRows[chineseRows.length - 1].page;
  return {
    itemId: `${paperId}-0T`,
    materialId: `${paperId}-T`,
    type: 'zh_en',
    sourceLocator: locator(firstP, lastP),
    title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Part IV Translation`,
    chinese,
    requiredInfoUnits: [],
    transcriptionState: 'draft',
    keyState: 'draft',
    evidenceState: 'draft',
    missingFields: ['required_info_units', 'reference_translation'],
  };
}

export function parseAnswerKeys(pages: LayoutPage[]): Record<number, string> {
  const keyPage = pages.find((p) => p.lines.some((l) => l.text.trim() === 'KEYS'));
  if (!keyPage) throw new Error('KEYS page not found');
  const ORIGIN = 56.8;
  const STEP = 52.2;
  const rows = new Map<number, { nums: Record<number, number>; letters: Record<number, string> }>();
  for (const l of keyPage.lines) {
    if (l.y > 760) continue;
    const toks = l.text.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    const col = Math.round((l.x - ORIGIN) / STEP);
    const bucket = Math.round(l.y * 10) / 10;
    let row = rows.get(bucket);
    if (!row) {
      row = { nums: {}, letters: {} };
      rows.set(bucket, row);
    }
    if (toks.every((t) => /^\d{1,2}$/.test(t))) {
      toks.forEach((t, i) => (row!.nums[col + i] = Number(t)));
    } else if (toks.every((t) => /^[A-O]$/.test(t))) {
      toks.forEach((t, i) => (row!.letters[col + i] = t));
    }
  }
  const sorted = [...rows.entries()].sort((a, b) => b[0] - a[0]);
  const keys: Record<number, string> = {};
  for (const [y, row] of sorted) {
    if (!Object.keys(row.nums).length) continue;
    const letterRow = sorted.find(([ly, lr]) => y - ly >= 5 && y - ly <= 22 && Object.keys(lr.letters).length > 0);
    if (!letterRow) throw new Error(`No answer letters row below numbers row y=${y}`);
    for (const [col, no] of Object.entries(row.nums)) {
      const letter = letterRow[1].letters[Number(col)];
      if (!letter) throw new Error(`Missing answer for question ${no} (col ${col})`);
      keys[no] = letter;
    }
  }
  return keys;
}

export function parsePaperLayout(
  paperId: PaperId,
  pages: LayoutPage[],
  externalAnswerKeys?: Record<number, string>,
): ParsedPaper {
  const m = /^CET4-(20\d{2})-(0[1-9]|1[0-2])-([123])$/.exec(paperId);
  if (!m) throw new Error(`Unsupported paper id: ${paperId}`);
  const examYear = Number(m[1]);
  const mm = m[2];
  const month = Number(mm);
  const variant = Number(m[3]) as 1 | 2 | 3;
  const rows = groupLayoutRows(pages);
  const keysPage = pages.find((p) => p.lines.some((l) => l.text.trim() === 'KEYS'))?.page ?? null;
  const hasPartII = rows.some((r) => /^Part II Listening Comprehension\b/.test(r.text));
  const hasSharedNotice = rows.some((r) => /听力试题与第二套一致|不再提供(?:独立)?听力部分/.test(r.text));
  const hasIndependentListening = hasPartII && pages.length >= 7 && !hasSharedNotice;

  const partIII = findRowIndex(rows, /^Part III Reading Comprehension\b/);
  if (partIII < 0) throw new Error('Part III not found');
  const writing = parseWriting(rows, paperId, examYear, month, variant);
  const listening = hasIndependentListening ? parseNumberedQuestions(rows.slice(0, partIII), [1, 25], false) : [];
  const wordBank = parseWordBank(rows, partIII, paperId, examYear, month, variant);
  const paragraphMatch = parseParagraphMatch(rows, partIII, paperId, examYear, month, variant);
  const careful = parseCarefulReading(rows, partIII, paperId, examYear, month, variant);
  const translation = parseTranslation(rows, paperId, examYear, month, variant, keysPage);
  const answerKeys = externalAnswerKeys ?? parseAnswerKeys(pages);

  return {
    paperId,
    exam: 'CET4',
    examYear,
    month,
    variant,
    actualExamDate: resolveExamDate(examYear, mm),
    pageCount: pages.length,
    hasIndependentListening,
    writing,
    listening,
    reading: {
      wordBank: wordBank.material,
      wordBankItems: wordBank.itemNos.map((no) => ({
        printedNo: no,
        sourceLocator: locator(wordBank.passagePages[0], wordBank.passagePages[1]),
      })),
      paragraphMatch: paragraphMatch.material,
      paragraphMatchItems: paragraphMatch.items,
      carefulReading: careful.passages,
      carefulReadingItems: careful.items,
    },
    translation,
    answerKeys,
  };
}

export function loadPaperLayout(paperId: string, root = path.resolve('data/sources')): LayoutPage[] {
  const file = path.join(root, paperId, 'paper-layout.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as LayoutPage[];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('parse-paper.ts');
if (isMain) {
  const id = process.argv[2] as PaperId;
  if (!id) throw new Error('Usage: parse-paper.ts <paperId>');
  const parsed = parsePaperLayout(id, loadPaperLayout(id));
  console.log(JSON.stringify({
    paperId: parsed.paperId,
    writing: parsed.writing.directions.slice(0, 80),
    listeningQuestionCount: parsed.listening.length,
    listeningOptionsOk: parsed.listening.every((q) => q.options.length === 4),
    wordBankParas: parsed.reading.wordBank.paragraphs.length,
    wordBank: parsed.reading.wordBank.wordBank,
    paragraphMatchParas: parsed.reading.paragraphMatch.paragraphs.length,
    paragraphMatchItems: parsed.reading.paragraphMatchItems.length,
    carefulPassages: parsed.reading.carefulReading.map((p) => p.paragraphs.length),
    carefulItemsOptionsOk: parsed.reading.carefulReadingItems.every((q) => q.options.length === 4),
    translation: parsed.translation.chinese,
    keyCount: Object.keys(parsed.answerKeys).length,
    listeningKeys: Object.fromEntries(Object.entries(parsed.answerKeys).filter(([k]) => Number(k) <= 25)),
  }, null, 2));
}
