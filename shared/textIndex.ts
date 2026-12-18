/**
 * Exact UTF-16 word-boundary indexing & flat interval sweeper (§3.1 & §6.4).
 *
 * Rules:
 * - Normalizes case, curly quotes, and typographic whitespace while preserving
 *   exact original UTF-16 character offsets [start, end).
 * - Strictly separates morphological forms: "achieve" does NOT match "achieved" or "achievement".
 * - Never substitutes synonyms as exact matches.
 */

export interface TextSpan {
  start: number;
  end: number;
}

export interface KeywordMatch extends TextSpan {
  paragraphId: string;
  sentenceId: string;
  keyword: string;
  matchedText: string;
}

export interface PassageSentence {
  id: string;
  text: string;
}

export interface PassageParagraph {
  id: string;
  label?: string;
  sentences: PassageSentence[];
}

export interface ExactMatchResult {
  totalHits: number;
  hitsByKeyword: Record<string, number>;
  matches: KeywordMatch[];
}

function normalizeChar(ch: string): string {
  if (ch === '\u2018' || ch === '\u2019' || ch === '\u02bc') return "'";
  if (ch === '\u201c' || ch === '\u201d') return '"';
  if (/\s/.test(ch)) return ' ';
  return ch.toLowerCase();
}

function isWordChar(ch: string): boolean {
  return /[a-z0-9']/i.test(ch);
}

/**
 * Normalize text while maintaining an index map from normalized index -> original UTF-16 index.
 */
function buildNormalizedProjection(text: string): { norm: string; origOffsets: number[] } {
  const chars: string[] = [];
  const origOffsets: number[] = [];
  let prevSpace = false;

  for (let i = 0; i < text.length; i++) {
    const c = normalizeChar(text[i]);
    if (c === ' ') {
      if (!prevSpace) {
        chars.push(' ');
        origOffsets.push(i);
        prevSpace = true;
      }
    } else {
      chars.push(c);
      origOffsets.push(i);
      prevSpace = false;
    }
  }
  return { norm: chars.join(''), origOffsets };
}

function normalizeQuery(keyword: string): string {
  return buildNormalizedProjection(keyword.trim()).norm;
}

/**
 * Find exact word-boundary occurrences of a single keyword in text, returning exact UTF-16 [start, end).
 */
export function findExactKeywordOffsets(text: string, keyword: string): TextSpan[] {
  const query = normalizeQuery(keyword);
  if (!query) return [];

  const { norm, origOffsets } = buildNormalizedProjection(text);
  const results: TextSpan[] = [];
  let pos = 0;

  while (pos <= norm.length - query.length) {
    const idx = norm.indexOf(query, pos);
    if (idx === -1) break;

    const beforeChar = idx > 0 ? norm[idx - 1] : '';
    const afterChar = idx + query.length < norm.length ? norm[idx + query.length] : '';
    const queryStartsWord = isWordChar(query[0]);
    const queryEndsWord = isWordChar(query[query.length - 1]);

    const leftOk = !queryStartsWord || !beforeChar || !isWordChar(beforeChar);
    const rightOk = !queryEndsWord || !afterChar || !isWordChar(afterChar);

    if (leftOk && rightOk) {
      const origStart = origOffsets[idx];
      const lastNormIdx = idx + query.length - 1;
      let origEnd = origOffsets[lastNormIdx] + 1;
      // Preserve exact original end if multiple spaces were collapsed inside phrase
      if (lastNormIdx + 1 < origOffsets.length && origEnd > origOffsets[lastNormIdx + 1]) {
        origEnd = origOffsets[lastNormIdx + 1];
      }
      results.push({ start: origStart, end: origEnd });
    }
    pos = idx + 1;
  }

  return results;
}

/**
 * Find union of exact word-boundary matches across an entire passage, sorted in reading order.
 * Does NOT rank paragraphs or hide distractors (§3.1).
 */
export function findExactMatchesInPassage(
  paragraphs: PassageParagraph[],
  keywords: string[],
): ExactMatchResult {
  const uniqueKeywords = Array.from(new Set(keywords.map((k) => k.trim()).filter(Boolean)));
  const hitsByKeyword: Record<string, number> = {};
  for (const kw of uniqueKeywords) {
    hitsByKeyword[kw] = 0;
  }

  const matches: KeywordMatch[] = [];

  for (const para of paragraphs) {
    for (const sent of para.sentences) {
      const sentMatches: KeywordMatch[] = [];
      for (const kw of uniqueKeywords) {
        const spans = findExactKeywordOffsets(sent.text, kw);
        hitsByKeyword[kw] += spans.length;
        for (const span of spans) {
          sentMatches.push({
            paragraphId: para.id,
            sentenceId: sent.id,
            keyword: kw,
            start: span.start,
            end: span.end,
            matchedText: sent.text.slice(span.start, span.end),
          });
        }
      }
      // Sort within sentence by reading order (start asc, end asc)
      sentMatches.sort((a, b) => a.start - b.start || a.end - b.end);
      matches.push(...sentMatches);
    }
  }

  return {
    totalHits: matches.length,
    hitsByKeyword,
    matches,
  };
}

export interface LayeredSpan extends TextSpan {
  layer: 'keyword' | 'evidence' | 'user';
  active?: boolean;
}

export interface FlatRenderSegment {
  start: number;
  end: number;
  text: string;
  hasKeyword: boolean;
  isActiveKeyword: boolean;
  hasEvidence: boolean;
  hasUserUnderline: boolean;
}

/**
 * Interval sweeper: converts potentially overlapping keyword/evidence/user spans
 * into strictly non-overlapping flat slices so DOM text never breaks or nests illegally.
 */
export function buildHighlightSegments(text: string, spans: LayeredSpan[]): FlatRenderSegment[] {
  if (!text) return [];
  const points = new Set<number>([0, text.length]);
  for (const s of spans) {
    const start = Math.max(0, Math.min(text.length, s.start));
    const end = Math.max(0, Math.min(text.length, s.end));
    if (start < end) {
      points.add(start);
      points.add(end);
    }
  }

  const sorted = Array.from(points).sort((a, b) => a - b);
  const segments: FlatRenderSegment[] = [];

  for (let i = 0; i < sorted.length - 1; i++) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (start >= end) continue;

    let hasKeyword = false;
    let isActiveKeyword = false;
    let hasEvidence = false;
    let hasUserUnderline = false;

    for (const s of spans) {
      if (s.start <= start && s.end >= end) {
        if (s.layer === 'keyword') {
          hasKeyword = true;
          if (s.active) isActiveKeyword = true;
        } else if (s.layer === 'evidence') {
          hasEvidence = true;
        } else if (s.layer === 'user') {
          hasUserUnderline = true;
        }
      }
    }

    segments.push({
      start,
      end,
      text: text.slice(start, end),
      hasKeyword,
      isActiveKeyword,
      hasEvidence,
      hasUserUnderline,
    });
  }

  return segments;
}
