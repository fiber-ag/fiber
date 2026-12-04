import type { Db } from './db/pool.ts';
import { runClaude, type ClaudeMeta, type RunClaude } from './llm.ts';
import { buildSchema, loadPrompt, userMessage, type ExtractInput, type Extracted } from './prompt.ts';
import { decodeEntities } from './rss.ts';
import { nameSpeakers, relabel, sessionSpeakers, speakerFromQuote, type Speaker } from './speakers.ts';

export type Status = 'ok' | 'unverified' | 'duplicate';
type Item = ExtractInput & { id: string; stream_session_id: string | null };
type Known = { statement: string; quote: string; entities: string[] };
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

// Novelty and duplicates are judged within one prompt version: a new version re-extracts every item
// and must not count the previous version's signals as already known.
async function knownSignals(db: Db, version: string, entityIds: string[]): Promise<Known[]> {
  return (await db.query(
    `select s.statement, s.quote, array_agg(se.entity_id) as entities
     from signals s
     join llm_calls c on c.id = s.call_id
     join signal_entities se on se.signal_id = s.id
     where s.status = 'ok' and c.prompt_version = $1 and s.created_at > now() - interval '7 days'
       and s.id in (select signal_id from signal_entities where entity_id = any($2))
     group by s.id order by s.id`,
    [version, entityIds],
  )).rows;
}

export type ItemResult = { statuses: Status[]; meta: ClaudeMeta };

// `speakers` are the named voices of a stream item's session. The model sees their names; the stored speaker of a
// stream signal is the registry person named for the turn its quote comes from, never the model's guess.
export async function extractItem(db: Db, item: Item, prompt: Prompt, run: RunClaude = runClaude, speakers: Speaker[] = []): Promise<ItemResult> {
  const ids = item.candidates.map((c) => c.id);
  const known = await knownSignals(db, prompt.version, ids);
  const body = relabel(item.body, new Map(speakers.map((s) => [s.label, s])));
  const input = userMessage({ ...item, body }, known.map((k) => k.statement));
  const { output, meta } = await run({ system: prompt.body, schema: buildSchema(ids), user: input });
  const signals = (output as { signals?: Extracted[] } | null)?.signals;
  let error = meta.error ?? (output !== null && !Array.isArray(signals) ? 'structured_output has no signals array' : null);

  const client = await db.connect();
  const statuses: Status[] = [];
  try {
    await client.query('begin');
    const insertCall = (err: string | null) =>
      client.query(
        `insert into llm_calls (item_id, step, prompt_version, model, input, output, error, duration_ms, usage)
         values ($1, 'extract', $2, $3, $4, $5, $6, $7, $8) returning id`,
        [item.id, prompt.version, meta.model, input, output === null ? null : JSON.stringify(output), err, meta.duration_ms,
         meta.usage && { ...meta.usage, cost_usd: meta.cost_usd }],
      );
    const callId: string = (await insertCall(error)).rows[0].id;
    try {
      for (const s of error ? [] : signals!) {
        const entities = uniqueEntities(s.entities);
        const verified = isGrounded(s.quote, item.title, item.body);
        const status: Status = !verified ? 'unverified' : !s.novel || isDuplicate({ ...s, entities }, known) ? 'duplicate' : 'ok';
        const label = item.source_kind === 'stream' ? (speakerFromQuote(item.body, s.quote)?.speaker ?? null) : null;
        const speaker = item.source_kind === 'stream' ? (speakers.find((v) => v.label === label)?.entity_id ?? null) : s.speaker;
        const signalId = (await client.query(
          `insert into signals (item_id, call_id, statement, kind, polarity, specific, novel, major, speaker_entity_id,
                                quote, quote_verified, status, speaker_label)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
          [item.id, callId, s.statement, s.kind, s.polarity, s.specific, s.novel, s.major, speaker, s.quote, verified, status, label],
        )).rows[0].id;
        await client.query(
          `insert into signal_entities (signal_id, entity_id, role) select $1, * from unnest($2::text[], $3::text[])`,
          [signalId, entities.map((e) => e.id), entities.map((e) => e.role)],
        );
        if (status === 'ok') known.push({ statement: s.statement, quote: s.quote, entities: entities.map((e) => e.id) });
        statuses.push(status);
      }
    } catch (err) {
      // A row the schema let through but the database rejects: keep the call, drop its signals.
      await client.query('rollback');
      await client.query('begin');
      error = `store failed: ${(err as Error).message}`;
      statuses.length = 0;
      await insertCall(error);
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
  return { statuses, meta: { ...meta, error } };
}

async function pendingItems(db: Db, version: string, limit: number | null, source: string | null): Promise<Item[]> {
  return (await db.query(
    `select i.id, i.source_id, src.kind as source_kind, i.title, i.body, i.stream_session_id,
            json_agg(json_build_object('id', e.id, 'name', e.name, 'type', e.type) order by e.id) as candidates
     from items i
     join sources src on src.id = i.source_id
     join item_mentions m on m.item_id = i.id
     join entities e on e.id = m.entity_id
     where i.triage = 'in' and src.kind <> 'treasury'
       and not exists (select 1 from llm_calls c where c.item_id = i.id and c.step = 'extract' and c.prompt_version = $1 and c.error is null)
       -- A failed call (outage, rate limit) is retried, but an item that keeps failing stops after 3 tries.
       and (select count(*) from llm_calls c where c.item_id = i.id and c.step = 'extract' and c.prompt_version = $1) < 3
       and ($3::text is null or i.source_id = $3)
     group by i.id, src.kind
     order by i.ingested_at, i.id
     limit $2`,
    [version, limit, source],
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

export type Summary = {
  version: string;
  calls: number;
  errors: number;
  statuses: Record<Status, number>;
  duration_ms: number;
  usage: Record<string, number>;
};

export async function extractOnce(
  db: Db,
  { limit = null, run = runClaude, version, source = null }: { limit?: number | null; run?: RunClaude; version?: string; source?: string | null } = {},
): Promise<Summary> {
  const prompt = await loadPrompt(version);
  const items = await pendingItems(db, prompt.version, limit, source);
  const sum: Summary = { version: prompt.version, calls: 0, errors: 0, statuses: { ok: 0, unverified: 0, duplicate: 0 }, duration_ms: 0, usage: {} };
  for (const [n, item] of items.entries()) {
    const speakers = item.stream_session_id ? await streamSpeakers(db, item, run) : [];
    const { statuses, meta } = await extractItem(db, item, prompt, run, speakers);
    sum.calls++;
    if (meta.error) sum.errors++;
    for (const s of statuses) sum.statuses[s]++;
    if (!meta.error) sum.duration_ms += meta.duration_ms ?? 0;
    for (const [k, v] of Object.entries({ ...meta.usage, cost_usd: meta.cost_usd ?? 0 })) sum.usage[k] = (sum.usage[k] ?? 0) + v;
    const counts = statuses.length ? statuses.join(' ') : 'none';
    const secs = meta.duration_ms ? `${(meta.duration_ms / 1000).toFixed(1)}s` : '-';
    console.log(`[${n + 1}/${items.length}] ${prompt.version} ${item.source_id} ${item.title.slice(0, 70)} -> ${meta.error ? `ERROR ${meta.error}` : counts} (${secs})`);
  }
  return sum;
}

export async function extractForever(db: Db, opts: { limit?: number | null; version?: string }) {
  for (;;) {
    await extractOnce(db, opts);
    await new Promise((r) => setTimeout(r, 30_000));
  }
}
