import fs from 'node:fs';

export interface DictionarySense {
  pos: string;
  meaningZh: string;
  senseKey: string;
}

export interface DictionaryWordEntry {
  phonetic: string;
  senses: DictionarySense[];
}

export interface DictionaryMeta {
  name: string;
  source: string;
  license: string;
  copyright: string;
  sourceUrl: string;
  selection: string;
  retrievedAt: string;
  notes: string;
}

interface DictionaryFile {
  meta: DictionaryMeta;
  words: Record<string, DictionaryWordEntry>;
  forms: Record<string, string>;
}

interface ResolvedWord {
  lemma: string;
  entry: DictionaryWordEntry;
  inflected: boolean;
}

export interface WordLookupResult {
  surfaceForm: string;
  lemma: string;
  phonetic: string;
  pos: string;
  senseKey: string;
  meaningZh: string;
  primaryMeaningZh: string;
  extraSenses: DictionarySense[];
  foundInLocalDict: boolean;
}

const DICTIONARY = JSON.parse(
  fs.readFileSync(new URL('./cet4-dictionary.json', import.meta.url), 'utf8'),
) as DictionaryFile;
const WORDS = DICTIONARY.words;
const FORMS = DICTIONARY.forms;
// Ordinary words (e.g. "constructor") must never resolve to Object.prototype.
Object.setPrototypeOf(WORDS, null);
Object.setPrototypeOf(FORMS, null);

export const CET4_DICTIONARY_META: DictionaryMeta = DICTIONARY.meta;
export const CET4_DICTIONARY_WORD_COUNT = Object.keys(WORDS).length;

type PosClass = 'n' | 'v' | 'adj' | 'adv' | 'det' | 'prep' | 'conj' | 'pron' | 'num' | 'art' | 'aux' | 'int' | 'abbr' | 'other';
type PosWeights = Record<PosClass, number>;

const DETERMINERS: Record<string, true> = {
  a: true, an: true, the: true, this: true, that: true, these: true, those: true,
  my: true, your: true, his: true, her: true, its: true, our: true, their: true,
  some: true, any: true, no: true, every: true, each: true, another: true,
  either: true, neither: true, much: true, many: true, few: true, several: true, such: true,
};
const MODALS: Record<string, true> = {
  to: true, will: true, would: true, can: true, could: true, shall: true, should: true,
  may: true, might: true, must: true, do: true, does: true, did: true,
};
const NEG_AUX: Record<string, true> = {
  "don't": true, "doesn't": true, "didn't": true, "won't": true, "can't": true,
  "couldn't": true, "shouldn't": true, "wouldn't": true, "mustn't": true, "isn't": true,
  "aren't": true, "wasn't": true, "weren't": true, "hasn't": true, "haven't": true, "hadn't": true,
};
const BE_FORMS: Record<string, true> = {
  be: true, am: true, is: true, are: true, was: true, were: true, been: true, being: true,
};
const HAVE_FORMS: Record<string, true> = { have: true, has: true, had: true, having: true };
const DEGREE_WORDS: Record<string, true> = {
  very: true, so: true, too: true, quite: true, rather: true, extremely: true, really: true,
  more: true, most: true, less: true, least: true, fairly: true, pretty: true, highly: true,
};
const PREPOSITIONS: Record<string, true> = {
  in: true, on: true, at: true, by: true, for: true, with: true, from: true, of: true,
  about: true, into: true, onto: true, through: true, over: true, under: true,
  between: true, among: true, without: true, within: true, across: true, behind: true,
  before: true, after: true, during: true, since: true, until: true, upon: true,
  against: true, around: true,
};
const SUBJECT_PRONOUNS: Record<string, true> = {
  i: true, you: true, he: true, she: true, it: true, we: true, they: true, who: true,
};
const NEXT_PREPOSITIONS: Record<string, true> = {
  of: true, in: true, on: true, at: true, for: true, with: true, from: true, by: true,
  about: true, into: true, onto: true,
};

function posClasses(label: string): PosClass[] {
  const out: PosClass[] = [];
  for (const raw of label.toLowerCase().split(/[/,\s]+/)) {
    const part = raw.replace(/\.+$/, '');
    let cls: PosClass | null = null;
    if (part === 'n' || part === 'pl') cls = 'n';
    else if (part === 'v' || part === 'vt' || part === 'vi' || part === 'modal') cls = 'v';
    else if (part === 'a' || part === 'adj') cls = 'adj';
    else if (part === 'ad' || part === 'adv') cls = 'adv';
    else if (part === 'det') cls = 'det';
    else if (part === 'prep' || part === 'pref') cls = 'prep';
    else if (part === 'conj') cls = 'conj';
    else if (part === 'pron') cls = 'pron';
    else if (part === 'num') cls = 'num';
    else if (part === 'art') cls = 'art';
    else if (part === 'aux') cls = 'aux';
    else if (part === 'int' || part === 'interj') cls = 'int';
    else if (part === 'abbr') cls = 'abbr';
    if (cls && !out.includes(cls)) out.push(cls);
  }
  return out.length ? out : ['other'];
}

function lookupExactOrForm(key: string): ResolvedWord | null {
  const direct = WORDS[key];
  if (direct) return { lemma: key, entry: direct, inflected: false };
  const formLemma = FORMS[key];
  const inflectedEntry = formLemma ? WORDS[formLemma] : undefined;
  if (formLemma && inflectedEntry) return { lemma: formLemma, entry: inflectedEntry, inflected: true };
  return null;
}

function morphologicalCandidates(key: string): string[] {
  const out: string[] = [];
  const add = (candidate: string) => {
    if (candidate.length >= 1 && candidate !== key && !out.includes(candidate)) out.push(candidate);
  };
  if (key.endsWith('ies') && key.length > 4) add(`${key.slice(0, -3)}y`);
  if (key.endsWith('ied') && key.length > 4) add(`${key.slice(0, -3)}y`);
  if (key.endsWith('es') && key.length > 3) {
    add(key.slice(0, -2));
    add(key.slice(0, -1));
  }
  if (key.endsWith('s') && !key.endsWith('ss') && key.length > 2) add(key.slice(0, -1));
  if (key.endsWith('ed') && key.length > 3) {
    const stem = key.slice(0, -2);
    add(stem);
    add(key.slice(0, -1));
    if (stem.length > 2 && stem.at(-1) === stem.at(-2)) add(stem.slice(0, -1));
  }
  if (key.endsWith('ing') && key.length > 4) {
    const stem = key.slice(0, -3);
    add(stem);
    add(`${stem}e`);
    if (stem.length > 2 && stem.at(-1) === stem.at(-2)) add(stem.slice(0, -1));
  }
  if (key.endsWith('er') && key.length > 3) {
    add(key.slice(0, -2));
    add(key.slice(0, -1));
  }
  if (key.endsWith('est') && key.length > 4) {
    add(key.slice(0, -3));
    add(key.slice(0, -2));
  }
  if (key.endsWith('ly') && key.length > 3) add(key.slice(0, -2));
  return out;
}

function resolveWord(key: string): ResolvedWord | null {
  if (!/^[a-z][a-z'-]*$/.test(key)) return null;
  const direct = lookupExactOrForm(key);
  if (direct) return direct;
  for (const candidate of morphologicalCandidates(key)) {
    const hit = lookupExactOrForm(candidate);
    if (hit) return { ...hit, inflected: true };
  }
  return null;
}

function primaryPosOf(token: string): PosClass[] {
  const resolved = resolveWord(token);
  if (!resolved || !resolved.entry.senses.length) return [];
  return posClasses(resolved.entry.senses[0].pos);
}

function tokenizeSentence(sentence: string): string[] {
  return sentence.toLowerCase().replace(/’/g, "'").match(/[a-z]+(?:['-][a-z]+)*/g) ?? [];
}

function applyInflectionHints(weights: PosWeights, surface: string, lemma: string, inflected: boolean) {
  if (inflected) {
    if (surface.endsWith('ing')) {
      weights.v += 4;
      weights.n += 1;
    } else if (surface.endsWith('ed')) {
      weights.v += 3;
      weights.adj += 2;
    } else if ((surface.endsWith('ies') && surface.length > 4) || (surface.endsWith('s') && !surface.endsWith('ss'))) {
      weights.n += 2;
      weights.v += 1;
    } else if (surface.endsWith('er') || surface.endsWith('est')) {
      weights.adj += 2;
    }
  }
  if (/(tion|sion|ment|ness|ity|ance|ence|ship|hood|ism|ist)$/.test(lemma)) weights.n += 2;
  if (lemma.endsWith('ly') && lemma.length > 3) weights.adv += 2;
  if (/(ful|ous|ive|able|ible|less|ic)$/.test(lemma)) weights.adj += 1.5;
  if (lemma === 'well') weights.adv += 2;
}

function applyContextHints(
  weights: PosWeights,
  lemma: string,
  surface: string,
  sentence: string | undefined,
) {
  if (!sentence) return;
  const tokens = tokenizeSentence(sentence);
  if (!tokens.length) return;
  const stripped = surface.replace(/'s$/, '').replace(/s'$/, '');
  const index = tokens.findIndex(
    (token) => token === surface || token === lemma || token === stripped || token.replace(/'s$/, '') === stripped,
  );
  if (index < 0) return;

  const prev = tokens[index - 1] ?? '';
  const prev2 = tokens[index - 2] ?? '';
  const next = tokens[index + 1] ?? '';

  if (DETERMINERS[prev] === true) {
    weights.n += 5;
    weights.adj += 1;
  }
  if (MODALS[prev] === true || NEG_AUX[prev] === true) weights.v += 6;
  if (BE_FORMS[prev] === true) {
    if (surface.endsWith('ing')) weights.v += 4;
    else if (surface.endsWith('ed')) {
      weights.v += 3;
      weights.adj += 2;
    } else {
      weights.adj += 3;
      weights.n += 1;
    }
  }
  if (HAVE_FORMS[prev] === true) {
    weights.v += 4;
    weights.adj += 1;
  }
  if (DEGREE_WORDS[prev] === true) {
    weights.adj += 4;
    weights.adv += 2;
  }
  if (PREPOSITIONS[prev] === true) {
    weights.n += 3;
    weights.adj += 1;
  }
  if (SUBJECT_PRONOUNS[prev] === true) weights.v += 3;

  const prevPos = primaryPosOf(prev);
  if (prev && prevPos.includes('adj') && !(DETERMINERS[prev] === true) && !(DEGREE_WORDS[prev] === true)) {
    weights.n += 2;
  }
  if (
    prev && prevPos.includes('v') && !prevPos.includes('n') &&
    !(BE_FORMS[prev] === true) && !(HAVE_FORMS[prev] === true) && !(MODALS[prev] === true) && !(NEG_AUX[prev] === true)
  ) {
    weights.n += 2;
    weights.adv += 1;
  }

  if (DETERMINERS[next] === true) weights.v += 3;
  if (next === 'to') {
    weights.v += 2;
    weights.n += 1;
  }
  if (NEXT_PREPOSITIONS[next] === true) weights.n += 2;
  if (next === 'that') weights.v += 3;

  const nextPos = primaryPosOf(next);
  if (next && nextPos.includes('n') && !nextPos.includes('v')) {
    weights.adj += 2;
  } else if (next && nextPos.includes('v') && !nextPos.includes('n')) {
    weights.n += 2;
  }

  // 固定短语与高频多义词的局部语境线索
  if (lemma === 'well' && (prev === 'as' || next === 'as' || prev === 'very' || prev === 'so' || prev === 'quite')) {
    weights.adv += 8;
  }
  if (lemma === 'close' && next === 'to') weights.adj += 6;
  if (lemma === 'present' && prev === 'at') weights.n += 6;
  if (lemma === 'present' && (next === 'study' || next === 'situation' || next === 'day' || next === 'time' || next === 'state')) {
    weights.adj += 5;
  }
  if (lemma === 'free' && (next === 'from' || next === 'of' || next === 'to' || next === 'time' || next === 'charge')) {
    weights.adj += 5;
  }
  if (lemma === 'free' && prev === 'for' && next !== 'charge' && next !== 'example') weights.adv += 4;
  if (lemma === 'lead' && (next === 'to' || next === 'a' || next === 'an' || next === 'the' || next === 'them' || next === 'us')) {
    weights.v += 4;
  }
  if (lemma === 'mean' && (next === 'that' || next === 'to' || prev === 'i' || prev === 'you' || prev === 'we' || prev === 'they' || prev === 'it')) {
    weights.v += 3;
  }
  if (lemma === 'state' && next === 'that') weights.v += 5;
  if (lemma === 'live' && (next === 'in' || next === 'with' || next === 'on' || next === 'for')) weights.v += 4;
  if (lemma === 'live' && (next === 'show' || next === 'broadcast' || next === 'music')) weights.adj += 5;
  if (lemma === 'record' && (prev === 'a' || prev === 'the' || next === 'of')) weights.n += 2;
  if (lemma === 'record' && nextPos.includes('n')) weights.n += 4;
  if (lemma === 'work' && prev2 === 'to') weights.v += 2;
}

function chooseSense(
  entry: DictionaryWordEntry,
  lemma: string,
  context: { surface: string; inflected: boolean; sentence?: string },
) {
  const weights: PosWeights = {
    n: 0, v: 0, adj: 0, adv: 0, det: 0, prep: 0, conj: 0, pron: 0,
    num: 0, art: 0, aux: 0, int: 0, abbr: 0, other: 0,
  };
  applyInflectionHints(weights, context.surface, lemma, context.inflected);
  applyContextHints(weights, lemma, context.surface, context.sentence);
  let bestIndex = 0;
  let bestScore = Number.NEGATIVE_INFINITY;
  entry.senses.forEach((sense, index) => {
    const score = posClasses(sense.pos).reduce((sum, cls) => sum + weights[cls], 0);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
    }
  });
  return entry.senses[bestIndex];
}

function pendingResult(rawWord: string, surfaceForm: string, key: string): WordLookupResult {
  const fallbackMeaning = '暂时没有释义，可先收藏原句';
  return {
    surfaceForm: surfaceForm || rawWord,
    lemma: key || rawWord.toLowerCase(),
    phonetic: '',
    pos: '待补',
    senseKey: `${key || 'word'}.pending`,
    meaningZh: fallbackMeaning,
    primaryMeaningZh: fallbackMeaning,
    extraSenses: [],
    foundInLocalDict: false,
  };
}

/**
 * 离线四级词库查词：先做词形还原（直接词条 → forms 屈折映射 → 规则回退），
 * 再结合词形与当前句子语境选出唯一主释义，其余义项放入 extraSenses 供详情展开。
 */
export function lookupWord(rawWord: string, sentence?: string): WordLookupResult {
  const raw = typeof rawWord === 'string' ? rawWord : '';
  const cleaned = raw.replace(/^[^a-zA-Z]+|[^a-zA-Z'-]+$/g, '');
  const surfaceKey = cleaned.toLowerCase().replace(/’/g, "'");
  if (!surfaceKey) return pendingResult(raw, cleaned, surfaceKey);

  const strippedKey = surfaceKey.replace(/'s$/, '').replace(/s'$/, '');
  let resolved = resolveWord(surfaceKey);
  if (!resolved && strippedKey !== surfaceKey) resolved = resolveWord(strippedKey);
  if (!resolved) return pendingResult(raw, cleaned, surfaceKey);

  const entry = resolved.entry;
  const primary = chooseSense(entry, resolved.lemma, {
    surface: surfaceKey,
    inflected: resolved.inflected || surfaceKey !== resolved.lemma,
    sentence,
  });
  const extraSenses = entry.senses
    .filter((sense) => sense.senseKey !== primary.senseKey)
    .map((sense) => ({ ...sense }));

  return {
    surfaceForm: cleaned || raw,
    lemma: resolved.lemma,
    phonetic: entry.phonetic,
    pos: primary.pos,
    senseKey: primary.senseKey,
    meaningZh: primary.meaningZh,
    primaryMeaningZh: primary.meaningZh,
    extraSenses,
    foundInLocalDict: true,
  };
}
