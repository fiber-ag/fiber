export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const durations = { '15m': 15 * MINUTE, '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * 24 * HOUR };
export type MoveWindow = keyof typeof durations;
export type Point = { at: number; price: number };

const streamWindows: MoveWindow[] = ['15m', '1h', '24h'];
const feedWindows: MoveWindow[] = ['1h', '24h', '7d'];

export type ClaimKind = 'stream' | 'article' | 'post' | 'x';

export function claimStart(kind: ClaimKind, firstSaidAt: Date): number | null {
  const said = firstSaidAt.getTime();
  if (!Number.isFinite(said)) return null;
  // A written time of exactly 00:00:00 UTC is almost always a date without a time; measuring from midnight would
  // put hours of unrelated movement inside the window, so such claims get no move.
  if (kind !== 'stream' && said % 86_400_000 === 0) return null;
  return said;
}

// A window is final only once the nearest sample after its end could have arrived: the edge tolerance
// (a sixth of the window, never more than the coarsest series Fiber reads, hourly) plus five minutes of data
// latency. Measuring earlier would save a number a later pass would not.
export const settle = (name: MoveWindow) => Math.min(HOUR, durations[name] / 6) + 5 * MINUTE;

/** How long a claim stays in the moves job and its price data in the cache; the 7d window settles well inside it. */
export const RETENTION_DAYS = 8;

export function elapsedWindows(kind: ClaimKind, start: number | null, now: number) {
  if (start === null) return [];
  const names = kind === 'stream' ? streamWindows : feedWindows;
  return names
    .map((name) => ({ name, end: start + durations[name] }))
    .filter(({ name, end }) => end + settle(name) <= now);
}

const macroProxies = new Map<string, readonly string[]>([
  ['rates', ['coin:bitcoin', 'coin:solana', 'cat:solana-ecosystem']],
  ['usd', ['coin:bitcoin', 'coin:solana', 'cat:solana-ecosystem']],
  ['liquidity', ['coin:bitcoin', 'coin:solana', 'cat:solana-ecosystem']],
  ['inflation', ['coin:bitcoin', 'coin:solana', 'cat:solana-ecosystem']],
  ['equities', ['coin:bitcoin', 'coin:solana']],
  ['credit', ['coin:bitcoin']],
  ['labor', ['coin:bitcoin']],
  ['oil', ['coin:bitcoin']],
  ['post-quantum', ['coin:bitcoin', 'coin:ethereum']],
  ['chip-export-controls', ['coin:nvidia-xstock', 'cat:artificial-intelligence']],
  ['ai-policy', ['cat:artificial-intelligence']],
]);

const validTarget = /^(coin|cat):[a-z0-9_-]+$/;
const fixedTargets = (target: string): readonly string[] =>
  macroProxies.get(target) ?? (validTarget.test(target) ? [target] : []);

export function moveTargets(targets: string[], extra?: ReadonlyMap<string, readonly string[]>): string[] {
  return [...new Set(targets.flatMap((target) => {
    const fixed = fixedTargets(target);
    return fixed.length ? fixed : (extra?.get(target)?.flatMap(fixedTargets) ?? []);
  }))];
}

function priceAt(points: Point[], time: number, tolerance: number): Point | undefined {
  let best: Point | undefined;
  for (const p of points) {
    if (!(p.price > 0) || !Number.isFinite(p.price) || !(Math.abs(p.at - time) <= tolerance)) continue;
    if (!best || Math.abs(p.at - time) < Math.abs(best.at - time)) best = p;
  }
  return best;
}

// `step` is the series' sampling interval. A series coarser than half the window gives no move (an hourly
// series cannot measure "+1h"). Otherwise each edge takes the nearest sample within one step and at most a
// sixth of the window, so at most a sixth of a measured move can fall outside the window.
export function priceMove(points: Point[], start: number, end: number, step: number) {
  if (step > (end - start) / 2) return null;
  const tolerance = Math.min(step, (end - start) / 6);
  const first = priceAt(points, start, tolerance);
  const last = priceAt(points, end, tolerance);
  if (!first || !last || first.at >= last.at) return null;
  const pct = ((last.price - first.price) / first.price) * 100;
  return Number.isFinite(pct) ? { startPrice: first.price, endPrice: last.price, pct } : null;
}

export function benchmarkFor(target: string, hasSolanaMint: boolean): string {
  if (target.startsWith('cat:') || (hasSolanaMint && target !== 'coin:solana')) return 'solana';
  return target === 'coin:bitcoin' ? 'ethereum' : 'bitcoin';
}
