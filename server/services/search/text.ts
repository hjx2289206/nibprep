import crypto from 'node:crypto';

const STOPWORDS: Record<string, true> = {
  a: true, an: true, and: true, are: true, as: true, at: true, be: true, by: true,
  for: true, from: true, in: true, is: true, it: true, of: true, on: true, or: true,
  that: true, the: true, this: true, to: true, was: true, were: true, will: true,
  with: true,
};

export function normalizeSearchQuery(raw: string): string {
  return raw
    .replace(/\u0000/g, ' ')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

export function normalizeTextForMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Latin words plus CJK runs and CJK bigrams for pure-PostgreSQL lexical recall. */
export function extractQueryTerms(query: string): string[] {
  const normalized = normalizeTextForMatch(query);
  if (!normalized) return [];
  const terms: string[] = [];
  const add = (term: string) => {
    const t = term.trim();
    if (t && !terms.includes(t)) terms.push(t);
  };

  const latin = normalized.match(/[a-z0-9]+(?:['-][a-z0-9]+)*/g) ?? [];
  for (const word of latin) add(word);

  const cjkRuns = normalized.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    add(run);
    if (run.length >= 2) {
      for (let i = 0; i < run.length - 1; i++) add(run.slice(i, i + 2));
    }
  }
  return terms;
}

export function scoringTerms(query: string): string[] {
  const all = extractQueryTerms(query);
  if (all.length === 0) return [];
  const meaningful = all.filter((term) => STOPWORDS[term] !== true);
  return meaningful.length > 0 ? meaningful : all;
}

export function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function computeContentHash(parts: {
  domain: string;
  sourceKind: string;
  sourceId: string;
  title: string;
  body: string;
  contentVersion: string;
}): string {
  return sha256Hex(
    [parts.domain, parts.sourceKind, parts.sourceId, parts.contentVersion, parts.title, parts.body].join('\u0001'),
  );
}

export interface LexicalScore {
  matched: boolean;
  score: number;
  matchedTerms: number;
}

/**
 * Deterministic lexical score over title + body. Combines phrase/substring hits
 * with term coverage so PostgreSQL-only retrieval works without any vector model.
 */
export function scoreLexicalDocument(
  doc: { title: string; body: string },
  query: string,
): LexicalScore {
  const normalizedQuery = normalizeTextForMatch(query);
  const terms = scoringTerms(query);
  if (!normalizedQuery || terms.length === 0) return { matched: false, score: 0, matchedTerms: 0 };

  const title = normalizeTextForMatch(doc.title);
  const body = normalizeTextForMatch(doc.body);
  const combined = `${title} ${body}`;
  let score = 0;
  let matchedTerms = 0;

  for (const term of terms) {
    const titleIdx = title.indexOf(term);
    const bodyIdx = body.indexOf(term);
    if (titleIdx < 0 && bodyIdx < 0) continue;
    matchedTerms++;
    let hits = 0;
    let from = 0;
    while (hits < 8) {
      const idx = combined.indexOf(term, from);
      if (idx < 0) break;
      hits++;
      from = idx + Math.max(1, term.length);
    }
    score += 2 + Math.min(hits, 5) * 0.25 + (titleIdx >= 0 ? 1.25 : 0);
  }

  if (matchedTerms === 0) return { matched: false, score: 0, matchedTerms: 0 };
  const minMatched = Math.ceil(terms.length * 0.6);
  if (matchedTerms < minMatched) return { matched: false, score: 0, matchedTerms: 0 };

  const coverage = matchedTerms / terms.length;
  score += coverage * 6;
  if (normalizedQuery.length >= 2 && combined.includes(normalizedQuery)) {
    score += 4;
    if (title.includes(normalizedQuery)) score += 2;
  }
  return { matched: true, score: Number(score.toFixed(6)), matchedTerms };
}

/** Escaped, parameterized OR predicate over a text column for lexical prefiltering. */
export function buildTextCandidatePredicate(
  columnSql: string,
  query: string,
  params: unknown[],
): string | null {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return null;
  const terms = extractQueryTerms(normalized).slice(0, 12);
  const clauses: string[] = [];
  params.push(normalized);
  clauses.push(
    `to_tsvector('english', coalesce(${columnSql}, '')) @@ plainto_tsquery('english', $${params.length})`,
  );
  if (terms.length > 0) {
    for (const term of terms) {
      params.push(`%${escapeLikePattern(term)}%`);
      clauses.push(`coalesce(${columnSql}, '') ILIKE $${params.length}`);
    }
  } else {
    params.push(`%${escapeLikePattern(normalized)}%`);
    clauses.push(`coalesce(${columnSql}, '') ILIKE $${params.length}`);
  }
  return `(${clauses.join(' OR ')})`;
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function parseJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error('The operation was aborted') as Error & { code?: string };
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  throw err;
}

export function combineSignals(
  userSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const onUserAbort = () => controller.abort();
  if (userSignal) {
    if (userSignal.aborted) controller.abort();
    else userSignal.addEventListener('abort', onUserAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener('abort', onUserAbort);
    },
  };
}
