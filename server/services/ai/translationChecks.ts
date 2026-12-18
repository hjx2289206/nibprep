// Rule-based signals for the private-economy passage. Never reuse them on other papers.
const facts = [
  [
    '政策主体',
    /\b(?:china (?:has |had )?(?:introduced|issued|adopted|implemented|launched)\b|chinese government|government of china|china['’]s government)\b/i,
  ],
  ['民营经济', /\bprivate (?:economy|enterprises?|businesses|sector|firms?)\b/i],
  ['支持政策', /\b(?:policies|measures|initiatives)\b/i],
  ['截至 2025 年 3 月底', /\b(?:end of march,? 2025|late march,? 2025|march 31,? 2025)\b/i],
  ['超过 5700 万家', /\b(?:over|more than|exceed\w*|surpass\w*)\s+(?:57(?:\.0+)?\s*million|57,?000,?000)\b/i],
  ['占比 92.3%', /(?<![\d.])92\.30*\s*(?:%|percent\b|per cent\b)/i],
  ['数量增长', /\b(?:grow\w*|increas\w*|ris\w*)\b/i],
  ['质量', /\bquality\b/i],
  ['结构', /\bstructure\b/i],
  ['研发投入', /\b(?:r&d|research and development)\b/i],
  ['信息技术', /\binformation technology\b/i],
  ['人工智能', /\b(?:artificial intelligence|ai)\b/i],
  ['核心竞争力', /\b(?:core competitiveness|core competenc\w*)\b/i],
  ['高质量发展', /\bhigh[- ]quality development\b/i],
  ['提供支撑', /\bsupport\w*\b/i],
] as const;

export function checkTranslationUnit(itemId: string, unit: string, text: string) {
  if (itemId !== 'CET4-2025-12-1-0T') return { covered: false, note: '此题还需要人工核对。' };
  const group = unit.includes('政府')
    ? facts.slice(0, 3)
    : unit.includes('5700')
      ? facts.slice(3, 6)
      : unit.includes('结构')
        ? facts.slice(6, 9)
        : unit.includes('研发')
          ? facts.slice(9, 12)
          : unit.includes('核心竞争力')
            ? facts.slice(12)
            : [];
  const gaps: string[] = group.filter(([, re]) => !re.test(text)).map(([label]) => label);
  if (unit.includes('5700') && /\b5\.7\s*million\b/i.test(text)) {
    gaps.push('5.7 million 是 570 万，原文 5700 万应为 57 million');
  }
  if (unit.includes('5700') && /\b(?:570\s*million|57\s*billion|570,?000,?000)\b/i.test(text)) {
    gaps.push(
      /\b57\s*billion\b/i.test(text)
        ? '57 billion 表示 570 亿，5700 万应写作 57 million'
        : '请检查数量级，5700 万应写作 57 million，570 million 表示 5.7 亿',
    );
  }
  if (!group.length) return { covered: false, note: '请人工核对该信息点。' };
  return gaps.length
    ? { covered: false, note: '请复核以下内容：' + gaps.join('、') }
    : { covered: true, note: '已找到关键表达，语义及对应关系仍需复核。' };
}
