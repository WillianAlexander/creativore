// Text normalisation for comparing a script with what speech recognition heard, and for aligning word timings.
// Numbers are spelled out (Spanish and English) so "1950" matches "mil novecientos cincuenta"; accents, case and
// punctuation are ignored. Deterministic and dependency-free.

const ES_UNITS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince',
  'dieciseis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidos', 'veintitres', 'veinticuatro', 'veinticinco', 'veintiseis',
  'veintisiete', 'veintiocho', 'veintinueve'];
const ES_TENS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const ES_HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];

function es999(n: number): string {
  if (n === 100) return 'cien';
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(ES_HUNDREDS[h]!);
  if (r) parts.push(r < 30 ? ES_UNITS[r]! : `${ES_TENS[Math.floor(r / 10)]}${r % 10 ? ` y ${ES_UNITS[r % 10]}` : ''}`);
  return parts.join(' ') || 'cero';
}

export function spanishNumber(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n >= 1e9) return String(n);
  if (n < 1000) return es999(n);
  if (n < 1e6) {
    const th = Math.floor(n / 1000);
    const r = n % 1000;
    return `${th === 1 ? 'mil' : `${es999(th).replace(/uno$/, 'un')} mil`}${r ? ` ${es999(r)}` : ''}`;
  }
  const m = Math.floor(n / 1e6);
  const r = n % 1e6;
  return `${m === 1 ? 'un millon' : `${spanishNumber(m).replace(/uno$/, 'un')} millones`}${r ? ` ${spanishNumber(r)}` : ''}`;
}

const EN_UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
  'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function en999(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${EN_UNITS[h]} hundred`);
  if (r) parts.push(r < 20 ? EN_UNITS[r]! : `${EN_TENS[Math.floor(r / 10)]}${r % 10 ? ` ${EN_UNITS[r % 10]}` : ''}`);
  return parts.join(' ') || 'zero';
}

export function englishNumber(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n >= 1e9) return String(n);
  if (n < 1000) return en999(n);
  // years read in pairs: 1950 → nineteen fifty (how narrators and Whisper say them)
  if (n >= 1100 && n < 2000 && n % 100 !== 0) return `${en999(Math.floor(n / 100))} ${n % 100 < 10 ? `oh ${EN_UNITS[n % 100]}` : en999(n % 100)}`;
  if (n < 1e6) return `${en999(Math.floor(n / 1000))} thousand${n % 1000 ? ` ${en999(n % 1000)}` : ''}`;
  return `${englishNumber(Math.floor(n / 1e6))} million${n % 1e6 ? ` ${englishNumber(n % 1e6)}` : ''}`;
}

export function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/**
 * Lowercase, no accents, no punctuation, digits spelled out in the given language. Thousands separators inside
 * numbers ("1.000.000", "1,000,000") are removed first.
 */
export function normalizeForMatch(text: string, lang: string): string {
  const isEs = lang.toLowerCase().startsWith('es');
  const spell = isEs ? spanishNumber : englishNumber;
  let s = text.replace(/(\d)[.,](?=\d{3}\b)/g, '$1');
  s = s.replace(/\d+/g, d => ` ${spell(Number(d))} `);
  s = stripAccents(s.toLowerCase());
  s = s.replace(/[^a-z0-9ñ\s'-]/g, ' ').replace(/['-]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export function tokens(text: string, lang: string): string[] {
  const n = normalizeForMatch(text, lang);
  return n ? n.split(' ') : [];
}

export function levenshtein<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean = (x, y) => x === y): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (eq(a[i - 1]!, b[j - 1]!) ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** Character similarity of two words, 0..1. */
export function wordSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const d = levenshtein([...a], [...b]);
  return 1 - d / Math.max(a.length, b.length, 1);
}

/** Word-level similarity of two texts after normalisation, 0..1 (1 = same words in the same order). */
export function textSimilarity(want: string, got: string, lang: string): number {
  const a = tokens(want, lang);
  const b = tokens(got, lang);
  if (a.length === 0 && b.length === 0) return 1;
  // near-identical words (a dropped accent, a plural) count as matches
  const d = levenshtein(a, b, (x, y) => wordSimilarity(x, y) >= 0.8);
  return 1 - d / Math.max(a.length, b.length);
}
