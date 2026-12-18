import { describe, expect, it } from 'vitest';
import { CET4_DICTIONARY_META, CET4_DICTIONARY_WORD_COUNT, lookupWord } from '../shared/dictionary.js';

describe('offline CET4 dictionary', () => {
  it('keeps source license metadata and broad CET4 coverage', () => {
    expect(CET4_DICTIONARY_META.source).toContain('ECDICT');
    expect(CET4_DICTIONARY_META.license).toBe('MIT');
    expect(CET4_DICTIONARY_WORD_COUNT).toBeGreaterThanOrEqual(4500);
    expect(lookupWord('library').foundInLocalDict).toBe(true);
    expect(lookupWord('library').phonetic.startsWith('/')).toBe(true);
  });

  it('reduces inflected forms to the lemma without inventing meanings', () => {
    expect(lookupWord('achieved')).toMatchObject({ lemma: 'achieve', foundInLocalDict: true });
    expect(lookupWord('children')).toMatchObject({ lemma: 'child', foundInLocalDict: true });
    expect(lookupWord('targets').lemma).toBe('target');
    expect(lookupWord('families').lemma).toBe('family');
  });

  it('supports inflected exam vocabulary and handles object property names as words', () => {
    expect(lookupWord('complies', 'She complies with the directions.')).toMatchObject({
      lemma: 'comply', primaryMeaningZh: expect.stringContaining('遵守'),
    });
    expect(lookupWord('circadian').primaryMeaningZh).toContain('节奏');
    expect(lookupWord('constructor').meaningZh).toEqual(expect.any(String));
  });

  it('selects one primary sense by context and keeps other senses for detail', () => {
    const verb = lookupWord('record', 'The school will record the interview.');
    expect(verb.senseKey).toBe('record.v.2');
    expect(verb.meaningZh).toContain('记录');
    expect(verb.extraSenses.some((sense) => sense.senseKey === 'record.n.1')).toBe(true);

    const noun = lookupWord('record', 'The record shows a clear rise.');
    expect(noun.senseKey).toBe('record.n.1');
    expect(noun.extraSenses.length).toBeGreaterThan(0);

    const wellAdv = lookupWord('well', 'She speaks English well and studies hard.');
    expect(wellAdv.pos).toBe('adv.');
    expect(lookupWord('well', 'A deep well supplies the village.').senseKey).toBe('well.n.1');
  });

  it('returns a pending entry for unknown words while preserving the surface form', () => {
    const unknown = lookupWord('Zyzzyva', 'Zyzzyva is not in the local bank.');
    expect(unknown.foundInLocalDict).toBe(false);
    expect(unknown.surfaceForm).toBe('Zyzzyva');
    expect(unknown.extraSenses).toEqual([]);
    expect(unknown.meaningZh).toBeTruthy();
  });
});
