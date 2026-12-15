import type pg from 'pg';
import { loadPrompt, runAgent, type Agent } from '../agent.ts';
import type { Prediction } from '../claim.ts';
import type { Db } from '../db/pool.ts';
import { isGrounded } from '../extract.ts';
import { runClaude, type RunClaude } from '../llm.ts';
import { cachedMarketData } from '../market-data.ts';
import { HOUR, MINUTE } from '../move-math.ts';
import { parseCoinPrices } from '../move-prices.ts';
import { toolRegistry } from '../tools/index.ts';
import { settlePrice } from './price.ts';

const DAY = 24 * HOUR;
// Failed attempts per claim (failed verdict calls plus recorded price failures) before it is no longer due.
export const MAX_ATTEMPTS = 3;
const CACHE_HISTORY = 3650 * DAY;
const VERDICT_PROMPT = 'v1';
const VERDICTS = ['true', 'false', 'unresolved'] as const;
type Verdict = (typeof VERDICTS)[number];
const TOOLS = ['fetch_article_text', 'wikipedia_summary', 'wikidata_search', 'wikidata_get_entity', 'sec_fetch_filing'].map((name) => toolRegistry.get(name)!);

export type DueClaim = {
  id: string;
  statement: string;
  kind: 'prediction' | 'fact';
  prediction: Prediction | null;
  target_time: string | null;
  said_at: Date;
  quote: string;
  speaker: string;
  coingecko_id: string | null;
};

// Claims with no verdict yet that passed review and have a known speaker: a piece of the claim's own evidence (not one a
// merge copied in) whose speaker voices the claim. A video claim's evidence must also be primary, its speaker from the
// title or the transcript; an article names its speaker in the text. Only a prediction is checked, once its target date
// is over: that is what a speaker's track record is made of. Facts, opinions and undated predictions never are (an undated
// price call is watched instead: see openCalls). (Facts
// were checked at once until 2026-12-14: 47 web-search calls found 32 true, 15 unresolved and none false, and no page
// shows a fact's verdict.) A claim that failed MAX_ATTEMPTS times is not due.
// What makes a claim checkable at all (see dueClaims): reviewed, a known speaker, no verdict yet, attempts left.
const CHECKABLE = `select c.id::text, c.statement, c.kind, c.prediction, to_char(c.target_time, 'YYYY-MM-DD') as target_time, c.first_said_at as said_at,
            ev.meta->>'quote' as quote, coalesce(p.name, ev.meta->>'speaker_name') as speaker, a.meta->>'coingecko_id' as coingecko_id
     from claims c
     left join video_claims vc on vc.claim_id = c.id
     join claim_reviews r on r.claim_id = c.id and r.passed
     join lateral (
       select e.meta from edges e
       join edges v on v.rel = 'voices' and v.src_kind = 'entity' and v.src_id = e.meta->>'speaker_id'
         and v.dst_kind = 'claim' and v.dst_id = c.id::text and v.retracted_at is null and not (v.meta ? 'merged_from')
       where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = c.id::text and e.retracted_at is null
         and not (e.meta ? 'merged_from')
         and (vc.claim_id is null or (e.meta->>'attribution' = 'primary' and e.meta->>'speaker_source' is not null))
       order by e.id limit 1
     ) ev on true
     left join entities p on p.id = ev.meta->>'speaker_id'
     left join entities a on c.prediction->>'type' = 'price' and a.id = c.prediction->>'asset'
     where c.status <> 'retracted'
       and not exists (select 1 from claim_verdicts x where x.claim_id = c.id)
       and (select count(*) from llm_calls l where l.step = 'verdict' and l.subject_kind = 'claim' and l.subject_id = c.id::text and l.error is not null)
         + (select count(*) from verdict_failures f where f.claim_id = c.id) < $2
       and c.kind = 'prediction'`;

export async function dueClaims(db: Db, limit: number): Promise<DueClaim[]> {
  const { rows } = await db.query(`${CHECKABLE} and c.target_time < (now() at time zone 'utc')::date order by c.id limit $1`, [limit, MAX_ATTEMPTS]);
  return rows;
}

// Open calls: a price forecast with a bar and no date ("Solana will reach $500"). It is never due by date, so it is
// looked at once a day, longest-unseen first, until the price touches the bar.
export async function openCalls(db: Db, limit: number): Promise<DueClaim[]> {
  const { rows } = await db.query(
    `${CHECKABLE} and c.target_time is null and c.prediction->>'type' = 'price' and c.prediction->'threshold'->>'value' is not null
       and not exists (select 1 from open_call_checks k where k.claim_id = c.id and k.checked_at > now() - interval '1 day')
     order by (select k.checked_at from open_call_checks k where k.claim_id = c.id) nulls first, c.id
     limit $1`, [limit, MAX_ATTEMPTS]);
  return rows;
}

const insertVerdict = (tx: pg.PoolClient | Db, v: { claim_id: string; verdict: Verdict; method: 'price' | 'agent'; evidence_url?: string | null; evidence_quote?: string | null; reason: string; call_id?: string | null }) =>
  tx.query(
    `insert into claim_verdicts (claim_id, verdict, method, evidence_url, evidence_quote, reason, call_id) values ($1, $2, $3, $4, $5, $6, $7)`,
    [v.claim_id, v.verdict, v.method, v.evidence_url ?? null, v.evidence_quote ?? null, v.reason, v.call_id ?? null]);

export type VerdictAnswer = { verdict: Verdict; evidence_url: string | null; evidence_quote: string | null; reason: string };

const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] };
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'evidence_url', 'evidence_quote', 'reason'],
  properties: { verdict: { type: 'string', enum: VERDICTS }, evidence_url: nullableString, evidence_quote: nullableString, reason: { type: 'string', minLength: 1 } },
};

export function verdictMessage(c: DueClaim): string {
  const p = c.prediction;
  return [
    `Statement: ${c.statement}`,
    `Quote: "${c.quote}"`,
    `Speaker: ${c.speaker}`,
    `Said at: ${c.said_at.toISOString()}`,
    `Kind: ${c.kind}`,
    ...(p?.type === 'event' ? [`Resolves if: ${p.resolves_if}`] : []),
    ...(c.target_time ? [`Target time: ${c.target_time}${p?.time_estimated ? ' (estimated: the speaker gave only a rough horizon)' : ''}`] : []),
    '',
    c.kind === 'fact' ? 'This is a fact: judge a fact as of said_at, not as of today.' : 'This is a prediction: judge it by its target time; judge a fact as of said_at.',
  ].join('\n');
}

function parseVerdict(output: unknown): VerdictAnswer {
  const o = output as Partial<VerdictAnswer> | null;
  if (!o || typeof o !== 'object') throw new Error('not an object');
  if (!VERDICTS.includes(o.verdict as Verdict)) throw new Error(`verdict ${String(o.verdict)}`);
  if (typeof o.reason !== 'string' || !o.reason) throw new Error('no reason');
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  return { verdict: o.verdict as Verdict, evidence_url: str(o.evidence_url), evidence_quote: str(o.evidence_quote), reason: o.reason };
}

// The agent's verdict is advice: a true or false stands only when its quote is found on the page it cites.
export async function verdictAgent(opts: { fetch?: typeof globalThis.fetch } = {}): Promise<Agent<DueClaim, VerdictAnswer, Verdict>> {
  const fetchArticle = toolRegistry.get('fetch_article_text')!;
  return {
    id: 'verdict',
    prompt: await loadPrompt('verdict', VERDICT_PROMPT),
    webSearch: true,
    tools: TOOLS,
    maxToolTurns: 8,
    schema: () => SCHEMA,
    message: verdictMessage,
    parse: parseVerdict,
    store: async (tx, callId, c, a) => {
      let { verdict, reason } = a;
      if (verdict !== 'unresolved' && (!a.evidence_url || !a.evidence_quote)) {
        [verdict, reason] = ['unresolved', `evidence missing: ${a.reason}`];
      } else if (verdict !== 'unresolved') {
        try {
          const page = await fetchArticle.execute({ url: a.evidence_url, max_chars: 40_000 }, { fetch: opts.fetch }) as { title: string | null; text: string };
          if (!isGrounded(a.evidence_quote!, page.title ?? '', page.text)) [verdict, reason] = ['unresolved', `evidence quote not found: ${a.reason}`];
        } catch (err) {
          [verdict, reason] = ['unresolved', `evidence fetch failed: ${(err as Error).message}`];
        }
      }
      await insertVerdict(tx, { claim_id: c.id, verdict, method: 'agent', evidence_url: a.evidence_url, evidence_quote: a.evidence_quote, reason, call_id: callId });
      return verdict;
    },
  };
}

// Price predictions are settled by code over CoinGecko data; no number comes from a model.
async function priceVerdict(db: Db, c: DueClaim & { prediction: Extract<Prediction, { type: 'price' }> }) {
  if (!c.coingecko_id) return { verdict: 'unresolved' as const, reason: 'no coingecko id' };
  const said = c.said_at.getTime();
  // "By target_time" includes the whole target day (UTC).
  const target = Date.parse(c.target_time!) + DAY - 1;
  const path = `/coins/${encodeURIComponent(c.coingecko_id)}/market_chart/range?vs_currency=usd&from=${Math.floor((said - DAY) / 1000)}&to=${Math.floor((Date.parse(c.target_time!) + DAY) / 1000)}`;
  const ttl = target < Date.now() - 2 * DAY ? CACHE_HISTORY : 5 * MINUTE;
  return settlePrice(parseCoinPrices(await cachedMarketData(db, path, ttl)), said, target, c.prediction.threshold);
}

export type OpenCallsSummary = { checked: number; hit: number; errors: number };

// One look at each open call not seen today. A touched bar is a true verdict; anything else leaves the call open: an
// open call can never be false, so it counts in nobody's record until it comes true. The whole history since the call is
// read under one cache key per coin and day said, refreshed when older than the daily look.
export async function openCallsOnce(db: Db, { limit = 20, now = Date.now() }: { limit?: number; now?: number } = {}): Promise<OpenCallsSummary> {
  const sum: OpenCallsSummary = { checked: 0, hit: 0, errors: 0 };
  for (const c of await openCalls(db, limit)) {
    try {
      if (c.coingecko_id) {
        const said = c.said_at.getTime();
        const path = `/coins/${encodeURIComponent(c.coingecko_id)}/market_chart/range?vs_currency=usd&from=${Math.floor((said - DAY) / 1000)}&to=${Math.floor(now / 1000)}`;
        const key = `open-call:${c.coingecko_id}:${c.said_at.toISOString().slice(0, 10)}`;
        const v = settlePrice(parseCoinPrices(await cachedMarketData(db, path, 20 * HOUR, key)), said, null, (c.prediction as Extract<Prediction, { type: 'price' }>).threshold);
        if (v.verdict === 'true') {
          await insertVerdict(db, { claim_id: c.id, verdict: 'true', method: 'price', reason: v.reason });
          sum.hit++;
        }
      }
      sum.checked++;
    } catch (err) {
      sum.errors++;
      console.log(`open call ${c.id} -> ERROR ${(err as Error).message}`);
    }
    await db.query(`insert into open_call_checks (claim_id) values ($1) on conflict (claim_id) do update set checked_at = now()`, [c.id]);
  }
  return sum;
}

export type VerdictsSummary = { checked: number; byVerdict: Record<string, number>; errors: number; cost_usd: number; open: OpenCallsSummary };

export async function verdictsOnce(
  db: Db, { limit = 20, run = runClaude, fetch }: { limit?: number; run?: RunClaude; fetch?: typeof globalThis.fetch } = {},
): Promise<VerdictsSummary> {
  const sum: VerdictsSummary = { checked: 0, byVerdict: {}, errors: 0, cost_usd: 0, open: { checked: 0, hit: 0, errors: 0 } };
  const agent = await verdictAgent({ fetch });
  const count = (v: Verdict) => {
    sum.checked++;
    sum.byVerdict[v] = (sum.byVerdict[v] ?? 0) + 1;
  };
  for (const c of await dueClaims(db, limit)) {
    const method = c.prediction?.type === 'price' ? 'price' : 'agent';
    try {
      if (method === 'price') {
        const v = await priceVerdict(db, c as Parameters<typeof priceVerdict>[1]);
        await insertVerdict(db, { claim_id: c.id, verdict: v.verdict, method: 'price', reason: v.reason });
        count(v.verdict);
        continue;
      }
      const r = await runAgent(db, agent, { kind: 'claim', id: c.id }, c, run);
      sum.cost_usd += r.meta.cost_usd ?? 0;
      if (r.error) {
        sum.errors++;
        console.log(`verdict claim ${c.id} -> ERROR ${r.error}`);
      } else count(r.result!);
    } catch (err) {
      // CoinGecko down or a bad row: the failure is recorded so the claim stays due only up to MAX_ATTEMPTS; the others go on.
      sum.errors++;
      const msg = (err as Error).message;
      console.log(`verdict claim ${c.id} -> ERROR ${msg}`);
      await db.query(`insert into verdict_failures (claim_id, method, error) values ($1, $2, $3)`, [c.id, method, msg.slice(0, 500)]);
    }
  }
  sum.open = await openCallsOnce(db, { limit });
  return sum;
}
