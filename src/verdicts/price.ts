import type { Threshold } from '../claim.ts';
import { HOUR, type Point } from '../move-math.ts';

const DAY = 24 * HOUR;

export type PriceVerdict = { verdict: 'true' | 'false' | 'unresolved'; reason: string };

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// "SOL reaches $500 by 2025" holds if any price from said_at through target_time touches the bar.
// ponytail: market_chart/range gives daily samples for ranges over 90 days, not intraday highs; switch to /coins/{id}/ohlc/range if a near-miss matters.
// An open call (targetTime null: a bar with no date) is true once the bar is touched and can never be false.
export function settlePrice(points: Point[], saidAt: number, targetTime: number | null, t: Threshold): PriceVerdict {
  const near = points.filter((p) => Math.abs(p.at - saidAt) <= DAY).sort((a, b) => Math.abs(a.at - saidAt) - Math.abs(b.at - saidAt));
  if (!near.length) return { verdict: 'unresolved', reason: 'no price at said_at' };
  if (t.value === null) return { verdict: 'unresolved', reason: 'no threshold value' };
  // A bar at or below zero (or a "0.5x up") is not a forecast a price can meet or miss.
  if (t.value <= 0) return { verdict: 'unresolved', reason: 'non-positive threshold' };
  const base = near[0].price;
  const up = t.direction === 'up';
  const bar = t.unit === 'pct' ? base * (1 + (up ? t.value : -t.value) / 100)
    : t.unit === 'x' ? (up ? base * t.value : base / t.value)
    : t.value;
  const hit = points.filter((p) => p.at >= saidAt && (targetTime === null || p.at <= targetTime) && (up ? p.price >= bar : p.price <= bar)).sort((a, b) => a.at - b.at)[0];
  if (hit) return { verdict: 'true', reason: `${up ? 'reached' : 'fell to'} ${hit.price} on ${day(hit.at)} against a bar of ${bar} (base ${base})` };
  if (targetTime === null) return { verdict: 'unresolved', reason: 'bar not reached yet' };
  if (!points.some((p) => p.at >= targetTime - 2 * DAY && p.at <= targetTime)) return { verdict: 'unresolved', reason: 'no price near target_time' };
  return { verdict: 'false', reason: `never ${up ? 'reached' : 'fell to'} ${bar} (base ${base}) by ${day(targetTime)}` };
}
