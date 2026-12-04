import type { Db } from './db/pool.ts';
import { earlierStories, sameStory } from './dedup.ts';
import { enrich } from './enrich.ts';
import { classifyOnce } from './classify.ts';
import { GATE_VERSION, gateItem } from './gate.ts';
import { runClaude, type ClaudeMeta, type RunClaude } from './llm.ts';
import { BATCH_SIZE, BATCH_VERSION, batchMessage, buildBatchSchema, routeBatch } from './batch.ts';
import { EXTRACT_VERSION, keepCandidates, loadPrompt, schemaFor, SUCCEEDS, userMessage, type ExtractInput, type Extracted } from './prompt.ts';
import { decodeEntities } from './rss.ts';
import { nameSpeakers, relabel, sessionSpeakers, speakerFromQuote, type Speaker } from './speakers.ts';

export type Status = 'ok' | 'unverified' | 'duplicate';
type Item = ExtractInput & { id: string; stream_session_id: string | null; policy: 'gate' | 'always' };
export type Known = { statement: string; quote: string; entities: string[] };
type Prompt = { version: string; body: string };

export function normalize(s: string): string {
  return decodeEntities(s)
    .normalize('NFKC')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isGrounded(quote: string, title: string, body: string): boolean {
  const q = normalize(quote);
  return q.length > 0 && normalize(`${title} ${body}`).includes(q);
}

const key = (s: string) => normalize(s).toLowerCase();

function isDuplicate(s: Extracted, known: Known[]): boolean {
  const ids = new Set(s.entities.map((e) => e.id));
  const [statement, quote] = [key(s.statement), key(s.quote)];
  return known.some((k) => k.entities.some((id) => ids.has(id)) && (key(k.statement) === statement || key(k.quote) === quote));
}

function uniqueEntities(entities: Extracted['entities']): Extracted['entities'] {
  const byId = new Map<string, Extracted['entities'][number]>();
  for (const e of entities) if (!byId.has(e.id) || e.role === 'subject') byId.set(e.id, e);
  return [...byId.values()];
}

// The status a returned signal is stored with; an ok signal joins `known` so a later restatement is a duplicate.
export function judge(s: Extracted, item: { title: string; body: string }, known: Known[]): { status: Status; entities: Extracted['entities']; verified: boolean } {
  const entities = uniqueEntities(s.entities);
  const verified = isGrounded(s.quote, item.title, item.body);
  const status: Status = !verified ? 'unverified' : !s.novel || isDuplicate({ ...s, entities }, known) ? 'duplicate' : 'ok';
  if (status === 'ok') known.push({ statement: s.statement, quote: s.quote, entities: entities.map((e) => e.id) });
  return { status, entities, verified };
}

// Novelty and duplicates are judged within one prompt version: a new version re-extracts every item
// and must not count the previous version's signals as already known. The batch prompt is the same
// extraction in another shape, so its signals count alongside the single-item prompt's.
const family = (version: string) => [version, BATCH_VERSION, ...(SUCCEEDS[version] ?? [])];

async function knownSignals(db: Db, version: string, entityIds: string[]): Promise<Known[]> {
  return (await db.query(
    `select s.statement, s.quote, array_agg(se.entity_id) as entities
     from signals s
     join llm_calls c on c.id = s.call_id
     join signal_entities se on se.signal_id = s.id
     where s.status = 'ok' and c.prompt_version = any($1) and s.created_at > now() - interval '7 days'
       and s.id in (select signal_id from signal_entities where entity_id = any($2))
     group by s.id order by s.id`,
    [family(version), entityIds],
  )).rows;
}

export type ItemResult = { statuses: Status[]; meta: ClaudeMeta };

// `speakers` are the named voices of a stream item's session. The model sees their names; the stored speaker of a
// stream signal is the registry person named for the turn its quote comes from, never the model's guess.
export async function extractItem(
  db: Db, item: Item, prompt: Prompt, run: RunClaude = runClaude, speakers: Speaker[] = [], thinking = LEVER_DEFAULTS.thinking,
): Promise<ItemResult> {
  const ids = item.candidates.map((c) => c.id);
  const known = await knownSignals(db, prompt.version, ids);
  const body = relabel(item.body, new Map(speakers.map((s) => [s.label, s])));
  const input = userMessage({ ...item, body }, known.map((k) => k.statement));
  const { output, meta } = await run({ system: prompt.body, schema: schemaFor(prompt.version, ids), user: input, thinking });
  const raw = (output as { signals?: Extracted[] } | null)?.signals;
  const signals = Array.isArray(raw) ? keepCandidates(raw, ids) : raw;
  let error = meta.error ?? (output !== null && !Array.isArray(signals) ? 'structured_output has no signals array' : null);

  const [statuses, stored] = await store(db, [{ item, signals: error ? [] : signals! }], { version: prompt.version, input, output, meta, error }, known, speakers);
  return { statuses: statuses[0], meta: { ...meta, error: stored } };
}

type Call = { version: string; input: string; output: unknown; meta: ClaudeMeta; error: string | null };

// One llm_calls row per item, each carrying its share of the call's usage, then each item's signals judged against
// that item's own text. A row the schema let through but the database rejects keeps the calls and drops all signals.
async function store(
  db: Db, parts: { item: Item; signals: Extracted[] }[], call: Call, known: Known[], speakers: Speaker[] = [],
): Promise<[Status[][], string | null]> {
  const share = 1 / parts.length;
  const usage = call.meta.usage && {
    ...Object.fromEntries(Object.entries(call.meta.usage).map(([k, v]) => [k, v * share])),
    cost_usd: call.meta.cost_usd === null ? null : call.meta.cost_usd * share,
    ...(parts.length > 1 ? { batch: parts.length } : {}),
  };
  let error = call.error;
  const client = await db.connect();
  const statuses: Status[][] = parts.map(() => []);
  try {
    await client.query('begin');
    const insertCalls = (err: string | null) => Promise.all(parts.map(async ({ item }) => (await client.query(
      `insert into llm_calls (item_id, step, prompt_version, model, input, output, error, duration_ms, usage)
       values ($1, 'extract', $2, $3, $4, $5, $6, $7, $8) returning id`,
      [item.id, call.version, call.meta.model, call.input, call.output === null ? null : JSON.stringify(call.output), err,
       call.meta.duration_ms, usage],
    )).rows[0].id as string));
    const callIds = await insertCalls(error);
    try {
      for (const [n, { item, signals }] of parts.entries()) {
        for (const s of signals) {
          const { status, entities, verified } = judge(s, item, known);
          const label = item.source_kind === 'stream' ? (speakerFromQuote(item.body, s.quote)?.speaker ?? null) : null;
          const speaker = item.source_kind === 'stream' ? (speakers.find((v) => v.label === label)?.entity_id ?? null) : s.speaker;
          const signalId = (await client.query(
            `insert into signals (item_id, call_id, statement, kind, polarity, specific, novel, major, speaker_entity_id,
                                  quote, quote_verified, status, speaker_label, attribution)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) returning id`,
            [item.id, callIds[n], s.statement, s.kind, s.polarity, s.specific, s.novel, s.major, speaker, s.quote, verified, status, label,
             s.attribution ?? null],
          )).rows[0].id;
          await client.query(
            `insert into signal_entities (signal_id, entity_id, role) select $1, * from unnest($2::text[], $3::text[])`,
            [signalId, entities.map((e) => e.id), entities.map((e) => e.role)],
          );
          statuses[n].push(status);
        }
      }
    } catch (err) {
      await client.query('rollback');
      await client.query('begin');
      error = `store failed: ${(err as Error).message}`;
      for (const st of statuses) st.length = 0;
      await insertCalls(error);
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
  return [statuses, error];
}

// Up to five gate-passed RSS items in one v3 call. Each returned signal is filed under its own item, keeps only that
// item's candidate ids, and is grounded against that item's text alone.
export async function extractBatch(
  db: Db, items: Item[], prompt: Prompt, run: RunClaude = runClaude, thinking = LEVER_DEFAULTS.thinking,
): Promise<{ statuses: Status[][]; meta: ClaudeMeta }> {
  const ids = [...new Set(items.flatMap((i) => i.candidates.map((c) => c.id)))];
  const known = await knownSignals(db, EXTRACT_VERSION, ids);
  const input = batchMessage(items, known.map((k) => k.statement));
  const { output, meta } = await run({ system: prompt.body, schema: buildBatchSchema(items), user: input, thinking });
  const error = meta.error ?? (output !== null && !Array.isArray((output as { items?: unknown }).items) ? 'structured_output has no items array' : null);
  const routed = error ? items.map(() => []) : routeBatch(output, items);
  const [statuses, stored] = await store(db, items.map((item, n) => ({ item, signals: routed[n] })), { version: prompt.version, input, output, meta, error }, known);
  return { statuses, meta: { ...meta, error: stored } };
}

async function pendingItems(db: Db, version: string, limit: number | null, source: string | null, gate: boolean): Promise<Item[]> {
  return (await db.query(
    `select i.id, i.source_id, src.kind as source_kind, src.extract as policy, i.title, i.body, i.stream_session_id,
            json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type) order by e.id) as candidates
     from items i
     join sources src on src.id = i.source_id
     join item_mentions m on m.item_id = i.id
     join entities e on e.id = m.entity_id
     where i.triage = 'in' and i.story_of is null and src.kind <> 'treasury'
       and not exists (select 1 from llm_calls c where c.item_id = i.id and c.step = 'extract' and c.prompt_version = any($1) and c.error is null)
       -- A failed call (outage, rate limit) is retried, but an item that keeps failing stops after 3 tries.
       and (select count(*) from llm_calls c where c.item_id = i.id and c.step = 'extract' and c.prompt_version = any($1)) < 3
       and not ($4 and exists (select 1 from llm_calls g where g.item_id = i.id and g.step = 'gate' and g.prompt_version = $5
                                 and g.error is null and g.output->>'extract' = 'false'))
       and ($3::text is null or i.source_id = $3)
     group by i.id, src.kind, src.extract
     order by i.ingested_at, i.id
     limit $2`,
    [family(version), limit, source, gate, GATE_VERSION],
  )).rows;
}

// Names the session's voices first (one call at most, only when new segments arrived), then adds the named
// registry people to the item's candidates so the model may attribute to them.
async function streamSpeakers(db: Db, item: Item, run: RunClaude): Promise<Speaker[]> {
  const r = await nameSpeakers(db, item.stream_session_id!, run);
  if (r.decision) {
    const names = r.named.map((s) => `${s.label}=${s.name}`).join(' ') || 'none';
    const outcome = !r.called ? '' : r.error ? ` -> ERROR ${r.error}` : ` -> named ${names}, dropped ${r.dropped.length}`;
    console.log(`speakers: ${item.stream_session_id} ${r.decision}${outcome}`);
  }
  const speakers = await sessionSpeakers(db, item.stream_session_id!);
  const have = new Set(item.candidates.map((c) => c.id));
  const linked = speakers.map((s) => s.entity_id).filter((id): id is string => id !== null && !have.has(id));
  if (linked.length) {
    const extra = (await db.query('select id, name, type from entities where id = any($1) order by id', [[...new Set(linked)]])).rows;
    item.candidates = [...item.candidates, ...extra];
  }
  return speakers;
}

// Cost levers in front of extraction. Each is switched by its env var ('0' off, anything else on); the defaults
// are the levers that passed the eval bar (see eval/runs/report.json).
// thinking: false extracts with MAX_THINKING_TOKENS=0. batch: gate-passed RSS items go to v3 five at a time.
export type Levers = { dedup: boolean; gate: boolean; thinking: boolean; batch: boolean };
export const LEVER_DEFAULTS: Levers = { dedup: true, gate: true, thinking: true, batch: false };

export function leversFromEnv(env: NodeJS.ProcessEnv = process.env): Levers {
  const on = (k: string, d: boolean) => (env[k] === undefined ? d : env[k] !== '0');
  return {
    dedup: on('FIBER_DEDUP', LEVER_DEFAULTS.dedup),
    gate: on('FIBER_GATE', LEVER_DEFAULTS.gate),
    thinking: on('FIBER_EXTRACT_THINKING', LEVER_DEFAULTS.thinking),
    batch: on('FIBER_BATCH', LEVER_DEFAULTS.batch),
  };
}

export type Summary = {
  version: string;
  calls: number;
  errors: number;
  statuses: Record<Status, number>;
  duration_ms: number;
  usage: Record<string, number>;
  repeats: number;
  gate: { yes: number; no: number; errors: number; cost_usd: number };
};

// Why an item is not extracted, or null to extract it. A repeat is recorded on the item; a gate decision is a
// stored llm_calls row, so neither is screened twice.
async function screen(db: Db, item: Item, lv: Levers, run: RunClaude, sum: Summary): Promise<string | null> {
  if (lv.dedup && item.source_kind === 'rss') {
    const entities = item.candidates.map((c) => c.id);
    const of = sameStory({ source_id: item.source_id, title: item.title, entities }, await earlierStories(db, { id: item.id, entities }));
    if (of) {
      await db.query('update items set story_of = $2 where id = $1', [item.id, of]);
      sum.repeats++;
      return `repeat of ${of.slice(0, 12)}`;
    }
  }
  if (lv.gate && item.policy === 'gate') {
    const g = await gateItem(db, item, run);
    if (g.meta.error) sum.gate.errors++;
    sum.gate[g.extract ? 'yes' : 'no']++;
    sum.gate.cost_usd += g.meta.cost_usd ?? 0;
    if (!g.extract) return `gate no: ${g.reason ?? ''}`;
  }
  return null;
}

export async function extractOnce(
  db: Db,
  { limit = null, run = runClaude, version, source = null, levers = leversFromEnv() }:
    { limit?: number | null; run?: RunClaude; version?: string; source?: string | null; levers?: Levers } = {},
): Promise<Summary> {
  const prompt = await loadPrompt(version);
  const items = await pendingItems(db, prompt.version, limit, source, levers.gate);
  const sum: Summary = {
    version: prompt.version, calls: 0, errors: 0, statuses: { ok: 0, unverified: 0, duplicate: 0 }, duration_ms: 0, usage: {},
    repeats: 0, gate: { yes: 0, no: 0, errors: 0, cost_usd: 0 },
  };
  const tally = (head: string, statuses: Status[], meta: ClaudeMeta, share = 1) => {
    sum.calls += share;
    if (meta.error) sum.errors += share;
    for (const s of statuses) sum.statuses[s]++;
    if (!meta.error) sum.duration_ms += (meta.duration_ms ?? 0) * share;
    for (const [k, v] of Object.entries({ ...meta.usage, cost_usd: meta.cost_usd ?? 0 })) sum.usage[k] = (sum.usage[k] ?? 0) + v * share;
    const secs = meta.duration_ms ? `${(meta.duration_ms / 1000).toFixed(1)}s` : '-';
    console.log(`${head} -> ${meta.error ? `ERROR ${meta.error}` : statuses.length ? statuses.join(' ') : 'none'} (${secs})`);
  };
  // Gate-passed RSS items wait here per source until five are ready; the rest flush at the end of the pass.
  const waiting = new Map<string, { item: Item; head: string }[]>();
  const batchPrompt = levers.batch ? await loadPrompt(BATCH_VERSION) : null;
  const flush = async (queued: { item: Item; head: string }[]) => {
    const { statuses, meta } = await extractBatch(db, queued.map((q) => q.item), batchPrompt!, run, levers.thinking);
    queued.forEach((q, n) => tally(`${q.head} [batch ${n + 1}/${queued.length}]`, statuses[n], meta, 1 / queued.length));
  };
  for (const [n, item] of items.entries()) {
    const head = `[${n + 1}/${items.length}] ${prompt.version} ${item.source_id} ${item.title.slice(0, 70)}`;
    const skip = await screen(db, item, levers, run, sum);
    if (skip) {
      console.log(`${head} -> skip, ${skip}`);
      continue;
    }
    if (batchPrompt && levers.gate && item.policy === 'gate' && item.source_kind === 'rss') {
      const queued = [...(waiting.get(item.source_id) ?? []), { item, head }];
      waiting.set(item.source_id, queued);
      if (queued.length === BATCH_SIZE) {
        waiting.delete(item.source_id);
        await flush(queued);
      }
      continue;
    }
    const speakers = item.stream_session_id ? await streamSpeakers(db, item, run) : [];
    const { statuses, meta } = await extractItem(db, item, prompt, run, speakers, levers.thinking);
    tally(head, statuses, meta);
  }
  for (const queued of waiting.values()) await flush(queued);
  return sum;
}

export async function extractForever(db: Db, opts: { limit?: number | null; version?: string }) {
  for (;;) {
    await extractOnce(db, opts);
    // Profiles for entities that just got their first claim; a lookup failure must not stop extraction.
    await enrich(db).catch((err) => console.error(`enrich: ${(err as Error).message}`));
    // Tag new claims with the markets they are about; `fiber moves --watch` prices them.
    await classifyOnce(db).catch((err) => console.error(`classify: ${(err as Error).message}`));
    await new Promise((r) => setTimeout(r, 30_000));
  }
}
