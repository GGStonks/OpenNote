/**
 * The scale along the ruler (Ruler.tsx): where its ticks and numbers go at a zoom, true to the page
 * (96 page px an inch, as a page prints).
 */
export type RulerUnit = 'cm' | 'mm' | 'in';
export const RULER_UNITS: RulerUnit[] = ['cm', 'mm', 'in'];

const KEY = 'opennote_ruler_unit';
const heard = new Set<() => void>();
let unit: RulerUnit | null = null;

/** The unit chosen (on the ruler or in Settings); until then the one of the device's region. */
export function rulerUnit(): RulerUnit {
  if (!unit) {
    let kept: string | null = null;
    try { kept = localStorage.getItem(KEY); } catch { /* private mode */ }
    unit = RULER_UNITS.find((u) => u === kept) ?? (/-(US|LR|MM)\b/i.test(navigator.language) ? 'in' : 'cm');
  }
  return unit;
}
export function setRulerUnit(u: RulerUnit): void {
  unit = u;
  try { localStorage.setItem(KEY, u); } catch { /* private mode */ }
  heard.forEach((l) => l());
}
export function onRulerUnit(l: () => void): () => void {
  heard.add(l);
  return () => void heard.delete(l);
}

const INCH = 96, CM = INCH / 2.54;

/** Closest ticks on screen (px): millimetres from about 90 % on. */
const TICK_GAP = 3.4;
/** Closest numbers (px), by how wide they come out: 12, 120, 12.5 or 12½. */
const numberGap = (u: RulerUnit, whole: boolean) => (!whole ? 36 : u === 'mm' ? 28 : 22);
/** Tick lengths, from the numbered ones down (px). */
const LENGTHS = [20, 15, 11, 8, 5.5];

/**
 * How a unit is divided, coarse to fine, as whole counts of its finest division: each divides the one
 * before it. `per`: the finest ones in a unit of the numbers; `numbered`: those that may carry one.
 */
const SCALES: Record<RulerUnit, { page: number; per: number; steps: number[]; numbered: number }> = {
  // Finest: a tenth of a millimetre. Numbers down to 5 mm (cm) and 1 mm (mm).
  cm: { page: CM / 100, per: 100, steps: [10000, 5000, 1000, 500, 100, 50, 10, 5, 1], numbered: 50 },
  mm: { page: CM / 100, per: 10, steps: [10000, 5000, 1000, 500, 100, 50, 10, 5, 1], numbered: 10 },
  // Finest: 1/64 in. Numbers down to a quarter.
  in: { page: INCH / 64, per: 64, steps: [6400, 640, 320, 64, 32, 16, 8, 4, 2, 1], numbered: 16 },
};

export interface RulerScale {
  /** Ticks: their place from the zero (screen px) and length. */
  ticks: { at: number; long: number }[];
  numbers: { at: number; text: string }[];
}

const FRACTION: Record<number, string> = { 16: '¼', 32: '½', 48: '¾' };

const label = (u: RulerUnit, n: number, per: number): string => {
  if (u !== 'in') return String(+(n / per).toFixed(2));
  const whole = Math.floor(n / per), part = FRACTION[n % per] ?? '';
  return whole || !part ? `${whole}${part}` : part;
};

/** The ticks and numbers between two places along the ruler (screen px from its zero). */
export function rulerScale(u: RulerUnit, zoom: number, from: number, to: number): RulerScale {
  const { page, per, steps, numbered } = SCALES[u], px = page * zoom;
  const shown = steps.filter((s) => s * px >= TICK_GAP);
  const named = steps.filter((s) => s >= numbered && s * px >= numberGap(u, s >= per)).pop() ?? steps[0];
  const fine = shown[shown.length - 1] ?? steps[0];
  const ranks = shown.filter((s) => s <= named);
  const ticks: RulerScale['ticks'] = [], numbers: RulerScale['numbers'] = [];
  for (let n = Math.ceil(from / px / fine) * fine; n * px <= to; n += fine) {
    const at = n * px, rank = ranks.findIndex((s) => n % s === 0);
    ticks.push({ at, long: LENGTHS[Math.min(rank, LENGTHS.length - 1)] });
    // Both ways from the zero, as nothing on a page is less than nothing long.
    if (n % named === 0) numbers.push({ at, text: label(u, Math.abs(n), per) });
  }
  return { ticks, numbers };
}

/** A length on the page (page px) as written on the ruler: to 0.1 mm, or 0.01 in. */
export function rulerLength(u: RulerUnit, px: number): string {
  if (u === 'in') return `${(px / INCH).toFixed(2)} in`;
  return u === 'cm' ? `${(px / CM).toFixed(2)} cm` : `${((px / CM) * 10).toFixed(1)} mm`;
}
