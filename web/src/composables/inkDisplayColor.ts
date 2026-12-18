/**
 * Display-only ink color mapping for low-contrast paper themes.
 * Stored stroke colors are never rewritten; this only resolves the paint color
 * at canvas render time so dark ink stays visible on dark paper.
 */
const DARK_PAPER_INK = '#e5e1d8';
const DARK_PAPER_RED = '#e06c65';
const DARK_PAPER_BLUE = '#7ab0fa';

const EXACT_DARK_MAP: Record<string, string> = {
  '#1f2937': DARK_PAPER_INK,
  '#111827': DARK_PAPER_INK,
  '#1c1917': DARK_PAPER_INK,
  '#1c1b19': DARK_PAPER_INK,
  '#22201d': DARK_PAPER_INK,
  '#000': DARK_PAPER_INK,
  '#000000': DARK_PAPER_INK,
  black: DARK_PAPER_INK,
  '#b3261e': DARK_PAPER_RED,
  '#dc2626': DARK_PAPER_RED,
  '#b83227': DARK_PAPER_RED,
  red: DARK_PAPER_RED,
  '#1e4e8c': DARK_PAPER_BLUE,
  '#2563eb': DARK_PAPER_BLUE,
  blue: DARK_PAPER_BLUE,
};

function parseHexColor(value: string): [number, number, number] | null {
  const raw = value.replace('#', '');
  if (raw.length === 3) {
    const r = parseInt(raw[0] + raw[0], 16);
    const g = parseInt(raw[1] + raw[1], 16);
    const b = parseInt(raw[2] + raw[2], 16);
    if ([r, g, b].every(Number.isFinite)) return [r, g, b];
    return null;
  }
  if (raw.length === 6) {
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    if ([r, g, b].every(Number.isFinite)) return [r, g, b];
  }
  return null;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function displayInkColor(color: string, paperDark: boolean): string {
  if (!paperDark) return color;
  const value = (color || '').trim();
  if (!value) return DARK_PAPER_INK;
  const lower = value.toLowerCase();
  const exact = EXACT_DARK_MAP[lower];
  if (exact) return exact;
  const rgb = parseHexColor(lower);
  if (!rgb) return color;
  if (relativeLuminance(rgb) >= 0.42) return color;
  const [r, g, b] = rgb;
  if (r > g * 1.35 && r > b * 1.35) return DARK_PAPER_RED;
  if (b > r * 1.3 && b > g * 1.15) return DARK_PAPER_BLUE;
  return DARK_PAPER_INK;
}
