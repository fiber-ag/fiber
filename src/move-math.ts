export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const durations = { '15m': 15 * MINUTE, '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * 24 * HOUR };
export type MoveWindow = keyof typeof durations;
export type Point = { at: number; price: number };

const streamWindows: MoveWindow[] = ['15m', '1h', '24h'];
const feedWindows: MoveWindow[] = ['1h', '24h', '7d'];

const normalize = (text: string) => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
const turnPattern = /^\[(?:(\d+):)?(\d+):(\d+)(?:\s+S\d+)?\]\s*(.*)$/;

type TimedText = { at: number; text: string };
type Claim = { kind: string; published_at: Date | null; body: string; quote: string; segments?: TimedText[] | null };

export function claimTime(item: Claim): number | null {
  const published = item.published_at?.getTime();
  if (published === undefined || !Number.isFinite(published)) return null;
  // A feed time of exactly 00:00:00 UTC is almost always a date without a time; measuring from midnight would
  // put hours of unrelated movement inside the window, so such claims get no move.
  if (item.kind === 'rss' || item.kind === 'coingecko') return published % 86_400_000 === 0 ? null : published;
  if (item.kind !== 'stream') return null;

  const quote = normalize(item.quote);
  if (!quote) return null;
  const turns = item.body.split('\n').flatMap((line) => {
    const turn = turnPattern.exec(line.trim());
    if (!turn || !turn[4].trim()) return [];
    const offset = Number(turn[1] ?? 0) * 3600 + Number(turn[2]) * 60 + Number(turn[3]);
    return [{ at: published + offset * 1000, text: normalize(turn[4]) }];
  });
  const body = turns.map(({ text }) => text).join(' ');
  const first = body.indexOf(quote);
  if (first < 0 || first !== body.lastIndexOf(quote)) return null;

  // A speaker turn can merge several timestamped ASR segments. Use the finer
  // timestamps only when the stored segments reconstruct this item's transcript.
  const segments = (item.segments ?? []).map(({ at, text }) => ({ at, text: normalize(text) })).filter(({ text }) => text);
  const timed = segments.map(({ text }) => text).join(' ') === body ? segments : turns;
  let position = 0;
  for (const { at, text } of timed) {
    if (position === first) return at;
    position += text.length + 1;
  }
  return null;
}

// A window is final only once the nearest sample after its end could have arrived: the edge tolerance
// (a sixth of the window, never more than the coarsest series Fiber reads, hourly) plus five minutes of data
// latency. Measuring earlier would save a number a later pass would not.
export const settle = (name: MoveWindow) => Math.min(HOUR, durations[name] / 6) + 5 * MINUTE;

/** How long a claim stays in the moves job and its price data in the cache; the 7d window settles well inside it. */
export const RETENTION_DAYS = 8;

export function elapsedWindows(kind: string, start: number | null, now: number) {
  if (start === null) return [];
  const names = kind === 'stream' ? streamWindows : kind === 'rss' || kind === 'coingecko' ? feedWindows : [];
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
]);

export function moveTargets(targets: string[]): string[] {
  return [...new Set(targets.flatMap((target) =>
    macroProxies.get(target) ?? (/^(coin|cat):[a-z0-9_-]+$/.test(target) ? [target] : []),
  ))];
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
