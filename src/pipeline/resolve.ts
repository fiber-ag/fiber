import type pg from 'pg';
import { loadPrompt, runAgent, type Agent, type Prompt } from '../agent.ts';
import { transaction, type Db } from '../db/pool.ts';
import { addEdge } from '../graph.ts';
import type { RunClaude } from '../llm.ts';

export const RESOLVE_PROMPT = 'v1';
// From the dev data on 2026-12-05: true duplicates scored 0.30 and 0.60, the closest unrelated pair 0.25.
export const MIN_STATEMENT_SIM = 0.28;
// A replayed clip or syndicated passage: near-identical evidence text.
export const MIN_SPAN_SIM = 0.6;
export const WINDOW_DAYS = 7;
const MAX_ATTEMPTS = 3;

const ACTIVE = `retracted_at is null`;
const spansOf = (claim: string) =>
  `select s.id, s.text from edges e join spans s on s.id::text = e.dst_id
   where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = ${claim}.id::text and e.${ACTIVE}`;

/** Live claim pairs worth asking the resolve agent about, as [lo, hi] ids. */
export async function pendingPairs(db: Db, version: string, limit: number | null): Promise<[string, string][]> {
  // ponytail: self-join grows with claims per week; switch to the `%` operator on the gin index when it is slow.
  const { rows } = await db.query(
    `select b.id::text as lo, a.id::text as hi from claims a join claims b on b.id < a.id
     where a.status = 'live' and b.status = 'live'
       and a.call_id is distinct from b.call_id
       and abs(extract(epoch from a.first_said_at - b.first_said_at)) <= $3 * 86400
       and exists (select 1 from edges x join edges y on y.dst_kind = 'entity' and y.dst_id = x.dst_id
                   where x.rel = 'about' and x.src_kind = 'claim' and x.src_id = a.id::text and x.${ACTIVE}
                     and y.rel = 'about' and y.src_kind = 'claim' and y.src_id = b.id::text and y.${ACTIVE})
       and (similarity(a.statement, b.statement) >= $4
            or exists (select 1 from (${spansOf('a')}) sa, (${spansOf('b')}) sb where sa.id <> sb.id and similarity(sa.text, sb.text) >= $5))
       and not exists (select 1 from edges l where l.rel in ('supports', 'attacks') and l.src_kind = 'claim' and l.dst_kind = 'claim' and l.${ACTIVE}
                       and ((l.src_id = a.id::text and l.dst_id = b.id::text) or (l.src_id = b.id::text and l.dst_id = a.id::text)))
       and not exists (select 1 from llm_calls c where c.step = 'resolve' and c.subject_kind = 'pair' and c.subject_id = b.id || ':' || a.id
                       and c.prompt_version = $1 and c.error is null)
       and (select count(*) from llm_calls c where c.step = 'resolve' and c.subject_kind = 'pair' and c.subject_id = b.id || ':' || a.id
            and c.prompt_version = $1) < $6
     order by b.id, a.id
     limit $2`,
    [version, limit, WINDOW_DAYS, MIN_STATEMENT_SIM, MIN_SPAN_SIM, MAX_ATTEMPTS]);
  return rows.map((r) => [r.lo, r.hi]);
}

type Threshold = { direction: string; value: number | null; unit: string | null } | null;
type PredictionJson = { type: string; threshold: Threshold; target_time: string | null } & Record<string, unknown>;

export type ClaimCard = {
  id: string;
  statement: string;
  stance: string;
  certainty: string;
  condition: string | null;
  target: string | null;
  prediction: PredictionJson | null;
  first_said_at: Date;
  status: string;
  entities: string[];
  evidence: { span_id: string; source_id: string; title: string; said_at: Date; quote: string; speaker_name: string | null; attribution: string }[];
};

export type Verdict = { verdict: 'same' | 're_report' | 'different'; reason: string };
const VERDICTS = ['same', 're_report', 'different'] as const;

export async function loadCard(db: Db | pg.PoolClient, id: string): Promise<ClaimCard | null> {
  const { rows } = await db.query(
    `select id::text, statement, stance, certainty, condition, target, prediction, first_said_at, status from claims where id = $1`, [id]);
  if (!rows.length) return null;
  const entities = await db.query(
    `select en.name from edges e join entities en on en.id = e.dst_id
     where e.rel = 'about' and e.src_kind = 'claim' and e.src_id = $1 and e.${ACTIVE} order by e.id`, [id]);
  const evidence = await db.query(
    `select s.id::text as span_id, ep.source_id, ep.title, s.said_at, e.meta from edges e
     join spans s on s.id::text = e.dst_id join episodes ep on ep.id = s.episode_id
     where e.rel = 'evidenced_by' and e.src_kind = 'claim' and e.src_id = $1 and e.${ACTIVE} order by s.said_at, s.id`, [id]);
  return {
    ...rows[0],
    entities: entities.rows.map((r) => r.name),
    evidence: evidence.rows.map((r) => ({
      span_id: r.span_id, source_id: r.source_id, title: r.title, said_at: r.said_at,
      quote: r.meta?.quote ?? '', speaker_name: r.meta?.speaker_name ?? null, attribution: r.meta?.attribution ?? '',
    })),
  };
}

/** The same-claim rule in code: a merge the model proposes is dropped when the claims differ in what could prove them wrong. */
export function checkPair(v: Verdict, a: ClaimCard, b: ClaimCard): string[] {
  if (v.verdict === 'different') return [];
  const out: string[] = [];
  const pa = a.prediction, pb = b.prediction;
  if (a.stance !== b.stance) out.push('stance differs');
  if (a.target && b.target && a.target !== b.target) out.push('target differs');
  if (!pa !== !pb) out.push('only one has a prediction');
  else if (pa && pb) {
    if (pa.type !== pb.type) out.push('prediction type differs');
    else {
      const ta = pa.threshold, tb = pb.threshold;
      if (ta && tb && ta.direction !== tb.direction) out.push('direction differs');
      else if (!ta !== !tb || (ta && tb && (ta.value !== tb.value || ta.unit !== tb.unit))) out.push('threshold differs');
      if ((pa.target_time ?? null) !== (pb.target_time ?? null)) out.push('target_time differs');
    }
  }
  if (!a.condition !== !b.condition) out.push('only one has a condition');
  return out.map((r) => `pair ${a.id}:${b.id}: ${r}`);
}

const COPIED = ['about', 'evidenced_by', 'refers_to', 'supports', 'attacks'];

/** Joins `loser` into `survivor`. Every edge written here carries `callId`, which is what undoMerge retracts. */
export async function mergePair(tx: pg.PoolClient, callId: string, survivor: ClaimCard, loser: ClaimCard, kind: 'same' | 're_report'): Promise<void> {
  const rels = kind === 'same' ? [...COPIED, 'voices'] : COPIED;
  await tx.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
     select src_kind, case when src_kind = 'claim' and src_id = $1 then $2 else src_id end,
            rel, dst_kind, case when dst_kind = 'claim' and dst_id = $1 then $2 else dst_id end,
            confidence, meta || jsonb_build_object('merged_from', $1::text), $3
     from edges
     where ${ACTIVE} and rel = any($4)
       and ((src_kind = 'claim' and src_id = $1) or (dst_kind = 'claim' and dst_id = $1))
       and not (src_kind = 'claim' and dst_kind = 'claim' and src_id in ($1, $2) and dst_id in ($1, $2))
     on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing`,
    [loser.id, survivor.id, callId, rels]);
  await addEdge(tx, { src_kind: 'claim', src_id: loser.id, rel: 'same_as', dst_kind: 'claim', dst_id: survivor.id, call_id: callId });
  if (kind === 're_report' && survivor.evidence.length) {
    const first = survivor.evidence[0].span_id;
    for (const e of loser.evidence) {
      if (e.span_id !== first) await addEdge(tx, { src_kind: 'span', src_id: e.span_id, rel: 're_report_of', dst_kind: 'span', dst_id: first, call_id: callId });
    }
  }
  await tx.query(`update claims set status = 'merged' where id = $1`, [loser.id]);
}

/** Undoes one resolve call's merge: retracts every edge it wrote and puts the merged claim back live. */
export async function undoMerge(db: Db, callId: string): Promise<boolean> {
  return transaction(db, async (tx) => {
    const { rows } = await tx.query(`select src_id from edges where call_id = $1 and rel = 'same_as' and ${ACTIVE}`, [callId]);
    if (!rows.length) return false;
    await tx.query(`update edges set retracted_at = now() where call_id = $1 and ${ACTIVE}`, [callId]);
    await tx.query(`update claims set status = 'live' where id = $1 and status = 'merged'`, [rows[0].src_id]);
    return true;
  });
}

const fmtCard = (label: string, c: ClaimCard) => [
  `${label} (claim ${c.id}, first said ${c.first_said_at.toISOString()})`,
  `Statement: ${c.statement}`,
  `Stance: ${c.stance}; certainty: ${c.certainty}; target: ${c.target ?? 'none'}; condition: ${c.condition ?? 'none'}`,
  `Prediction: ${c.prediction ? JSON.stringify(c.prediction) : 'none'}`,
  `Entities: ${c.entities.join(', ')}`,
  'Evidence:',
  ...c.evidence.map((e) => `- ${e.source_id} | ${e.said_at.toISOString()} | ${e.title} | speaker: ${e.speaker_name ?? 'none'} (${e.attribution}) | "${e.quote}"`),
].join('\n');

type Resolved = { merged: boolean; verdict: Verdict['verdict']; dropped: string[] };

export async function resolveAgent(version: string = RESOLVE_PROMPT, prompt?: Prompt): Promise<Agent<[ClaimCard, ClaimCard], Verdict, Resolved>> {
  return {
    id: 'resolve',
    model: 'sonnet',
    prompt: prompt ?? await loadPrompt('resolve', version),
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['verdict', 'reason'],
      properties: { verdict: { type: 'string', enum: VERDICTS }, reason: { type: 'string', minLength: 1, maxLength: 300 } },
    }),
    message: ([a, b]) => `${fmtCard('Claim A', a)}\n\n${fmtCard('Claim B', b)}`,
    parse: (output) => {
      const o = output as Partial<Verdict> | null;
      if (!VERDICTS.includes(o?.verdict as never)) throw new Error('no verdict');
      return { verdict: o!.verdict!, reason: String(o!.reason ?? '') };
    },
    store: async (tx, callId, [a, b], v) => {
      const live = await tx.query(`select id::text from claims where id = any($1) and status = 'live' for update`, [[a.id, b.id]]);
      const dropped = live.rowCount === 2 ? checkPair(v, a, b)
        : [a, b].filter((c) => !live.rows.some((r) => r.id === c.id)).map((c) => `claim ${c.id} no longer live`);
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      const merged = v.verdict !== 'different' && dropped.length === 0;
      if (merged) await mergePair(tx, callId, a, b, v.verdict as 'same' | 're_report');
      return { merged, verdict: v.verdict, dropped };
    },
  };
}

export const EVENTS_PROMPT = 'v1';
// An existing event is offered to the events agent when its name is this close to a part of the statement.
const MIN_EVENT_SIM = 0.4;
const KINDS = ['scheduled', 'happened'] as const;

export type EventRef = { event_id: string | null; name: string; occurs_on: string | null; kind: (typeof KINDS)[number] };
type EventCandidate = { id: string; name: string; occurs_on: string; kind: string };
export type EventsInput = { claim: ClaimCard; candidates: EventCandidate[] };

const validDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(Date.parse(d)).toISOString().slice(0, 10) === d;

export function checkEvents(refs: EventRef[], candidates: string[]): { ok: EventRef[]; dropped: string[] } {
  const ok: EventRef[] = [], dropped: string[] = [];
  for (const r of refs) {
    if (r.event_id !== null) {
      if (candidates.includes(r.event_id)) ok.push(r);
      else dropped.push(`event ${r.event_id} not a candidate`);
    } else if (!r.occurs_on) dropped.push(`event ${r.name}: no date`);
    else if (!validDate(r.occurs_on)) dropped.push(`event ${r.name}: bad date ${r.occurs_on}`);
    else ok.push(r);
  }
  return { ok, dropped };
}

async function pendingEventClaims(db: Db, version: string, limit: number | null): Promise<EventsInput[]> {
  const { rows } = await db.query(
    `select c.id::text from claims c
     where c.status = 'live'
       and not exists (select 1 from llm_calls l where l.step = 'events' and l.subject_kind = 'claim' and l.subject_id = c.id::text and l.prompt_version = $1 and l.error is null)
       and (select count(*) from llm_calls l where l.step = 'events' and l.subject_kind = 'claim' and l.subject_id = c.id::text and l.prompt_version = $1) < $2
     order by c.id limit $3`, [version, MAX_ATTEMPTS, limit]);
  const out: EventsInput[] = [];
  for (const { id } of rows) {
    const claim = (await loadCard(db, id))!;
    const candidates = (await db.query(
      `select id::text, name, occurs_on::text, kind from events where word_similarity(name, $1) >= $2
       order by word_similarity(name, $1) desc, id limit 10`, [claim.statement, MIN_EVENT_SIM])).rows;
    out.push({ claim, candidates });
  }
  return out;
}

type Linked = { refers: number; created: number; dropped: string[] };

export async function eventsAgent(version: string = EVENTS_PROMPT, prompt?: Prompt): Promise<Agent<EventsInput, EventRef[], Linked>> {
  return {
    id: 'events',
    model: 'haiku',
    prompt: prompt ?? await loadPrompt('events', version),
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['events'],
      properties: {
        events: {
          type: 'array', maxItems: 3,
          items: {
            type: 'object', additionalProperties: false, required: ['event_id', 'name', 'occurs_on', 'kind'],
            properties: {
              event_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              name: { type: 'string', minLength: 1, maxLength: 80 },
              occurs_on: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
              kind: { type: 'string', enum: KINDS },
            },
          },
        },
      },
    }),
    message: ({ claim: c, candidates }) => [
      `Claim ${c.id}, first said ${c.first_said_at.toISOString()}`,
      `Statement: ${c.statement}`,
      `Condition: ${c.condition ?? 'none'}`,
      `Prediction: ${c.prediction ? JSON.stringify(c.prediction) : 'none'}`,
      `Entities: ${c.entities.join(', ')}`,
      'Known events:',
      ...(candidates.length ? candidates.map((e) => `- ${e.id} | ${e.name} | ${e.occurs_on} | ${e.kind}`) : ['(none)']),
    ].join('\n'),
    parse: (output) => {
      const o = output as { events?: unknown } | null;
      if (!Array.isArray(o?.events)) throw new Error('no events array');
      return o.events as EventRef[];
    },
    store: async (tx, callId, { claim, candidates }, refs) => {
      const { ok, dropped } = checkEvents(refs, candidates.map((c) => c.id));
      await tx.query('update llm_calls set dropped = $1 where id = $2', [dropped, callId]);
      let created = 0;
      for (const r of ok) {
        let id = r.event_id;
        if (id === null) {
          // The unique key folds the same event named twice in different case into one row.
          const row = (await tx.query(
            `insert into events (name, occurs_on, kind, call_id) values ($1, $2, $3, $4)
             on conflict ((lower(name)), occurs_on) do update set name = events.name returning id::text, (xmax = 0) as inserted`,
            [r.name, r.occurs_on, r.kind, callId])).rows[0];
          id = row.id as string;
          if (row.inserted) created++;
        }
        await addEdge(tx, { src_kind: 'claim', src_id: claim.id, rel: 'refers_to', dst_kind: 'event', dst_id: id, call_id: callId });
      }
      return { refers: ok.length, created, dropped };
    },
  };
}

export type ResolveSummary = { pairs: number; merged: number; re_reports: number; events: number; refers: number; calls: number; errors: number; dropped: number; cost_usd: number };

/** Stage 6: resolve candidate pairs into one claim, then link live claims to events. Pairs are re-checked live before each call, so a chain in one pass costs no call. */
export async function resolveOnce(
  db: Db,
  { limit = null, run, version = RESOLVE_PROMPT, prompt, eventsVersion = EVENTS_PROMPT, eventsPrompt }:
    { limit?: number | null; run?: RunClaude; version?: string; prompt?: Prompt; eventsVersion?: string; eventsPrompt?: Prompt } = {},
): Promise<ResolveSummary> {
  const sum: ResolveSummary = { pairs: 0, merged: 0, re_reports: 0, events: 0, refers: 0, calls: 0, errors: 0, dropped: 0, cost_usd: 0 };
  const pairs = await pendingPairs(db, version, limit);
  sum.pairs = pairs.length;
  const agent = pairs.length ? await resolveAgent(version, prompt) : null;
  for (const [lo, hi] of pairs) {
    const cards = await Promise.all([loadCard(db, lo), loadCard(db, hi)]);
    if (cards.some((c) => c?.status !== 'live')) continue;
    // The earlier claim survives (lower id on a tie).
    const [a, b] = (cards as ClaimCard[]).sort((x, y) => x.first_said_at.getTime() - y.first_said_at.getTime() || Number(x.id) - Number(y.id));
    const r = await runAgent(db, agent!, { kind: 'pair', id: `${lo}:${hi}` }, [a, b], run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.errors++;
    if (r.result?.merged) sum.merged++;
    if (r.result?.merged && r.result.verdict === 're_report') sum.re_reports++;
    sum.dropped += r.result?.dropped.length ?? 0;
    const outcome = r.error ? `ERROR ${r.error}` : `${r.result!.verdict}${r.result!.merged ? `, ${b.id} merged into ${a.id}` : ''}${r.result!.dropped.length ? `, dropped: ${r.result!.dropped.join('; ')}` : ''}`;
    console.log(`resolve ${lo}:${hi} -> ${outcome}`);
  }

  const claims = await pendingEventClaims(db, eventsVersion, limit);
  const events = claims.length ? await eventsAgent(eventsVersion, eventsPrompt) : null;
  for (const input of claims) {
    const r = await runAgent(db, events!, { kind: 'claim', id: input.claim.id }, input, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) sum.errors++;
    sum.refers += r.result?.refers ?? 0;
    sum.events += r.result?.created ?? 0;
    sum.dropped += r.result?.dropped.length ?? 0;
    const outcome = r.error ? `ERROR ${r.error}` : `${r.result!.refers} refers${r.result!.dropped.length ? `, dropped: ${r.result!.dropped.join('; ')}` : ''}`;
    console.log(`events claim ${input.claim.id} -> ${outcome}`);
  }
  return sum;
}
