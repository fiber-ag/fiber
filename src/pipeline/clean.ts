import { loadPrompt, runAgent, type Agent, type Prompt, type Subject } from '../agent.ts';
import type { Db } from '../db/pool.ts';
import { NOISE_LABELS, RETRACTABLE, markNoise, markReextract, mergeClaims, reassignSpan, renameEntity, retractEdge } from '../edits.ts';
import { addAlias, type Actor } from '../identity.ts';
import type { RunClaude } from '../llm.ts';
import { MIN_STATEMENT_SIM, WINDOW_DAYS, checkPair, loadCard, stanceLine, type ClaimCard } from './resolve.ts';
import { MAX_ATTEMPTS, reextractOnce, type ReextractSummary } from './run.ts';

// The cleaning agent. Code finds cases (claims whose review failed, look-alike entities an agent or a person made), the
// agent proposes typed edits, code checks each one against the case and drops what fails, with reasons. Edits that a later
// undo restores exactly and that touch one claim's record apply on their own; identity edits wait for a person.

export const CLEAN_PROMPT = 'v1';
// ponytail: look-alike thresholds picked from the dev misspellings (Dani Berg / Dani Burger: 0.38 / 0.60); tune from proposals.
export const MIN_ENTITY_SIM = 0.45;
export const MIN_ENTITY_WORD_SIM = 0.6;
export const MAX_EDITS = 3;
const MAX_SIMILAR = 3;

export const EDITS = ['retract_edge', 'merge_claims', 'mark_span_noise', 'reextract_claim', 'reassign_span_speaker', 'add_alias', 'rename_entity'] as const;
export type EditName = (typeof EDITS)[number];
export const AUTO: readonly EditName[] = ['retract_edge', 'merge_claims', 'mark_span_noise', 'reextract_claim'];
const CLAIM_EDITS: readonly EditName[] = ['retract_edge', 'merge_claims', 'mark_span_noise', 'reextract_claim', 'reassign_span_speaker'];

export type ProposedEdit = {
  edit: EditName; edge_id: string | null; claim_id: string | null; span_id: string | null; entity_id: string | null;
  to: string | null; label: string | null; name: string | null; reason: string;
};

export type ClaimCase = {
  kind: 'claim';
  card: ClaimCard;
  reextract: string | null;
  // The claim's source was already re-read for an earlier flagged claim: one re-read per source, so a judge that keeps
  // failing the same text cannot loop the arguments agent.
  reread: boolean;
  failed: string[];
  note: string;
  edges: { id: string; rel: string; other: string; name: string | null }[];
  spans: { id: string; text: string; stream: boolean; voice_label: string | null; person_id: string | null; noise: string | null }[];
  similar: ClaimCard[];
  speakers: { id: string; name: string }[];
};
type Side = { id: string; name: string; type: string; origin: string | null; uses: number };
export type EntityCase = { kind: 'entities'; a: Side; b: Side };
export type Case = ClaimCase | EntityCase;

const subjectOf = (c: Case): Subject => (c.kind === 'claim' ? { kind: 'claim', id: c.card.id } : { kind: 'pair', id: `${c.a.id}|${c.b.id}` });

const NOT_DONE = (kind: string, id: string) => `
  not exists (select 1 from llm_calls l where l.step = 'clean' and l.subject_kind = '${kind}' and l.subject_id = ${id} and l.prompt_version = $1 and l.error is null)
  and (select count(*) from llm_calls l where l.step = 'clean' and l.subject_kind = '${kind}' and l.subject_id = ${id} and l.prompt_version = $1) < ${MAX_ATTEMPTS}`;

async function claimCase(db: Db, id: string, failed: string[], note: string): Promise<ClaimCase> {
  const card = (await loadCard(db, id))!;
  const { reextract, reread } = (await db.query(
    `select c.reextract, exists (
       select 1 from llm_calls mine join llm_calls prev on prev.step = mine.step and prev.subject_kind = mine.subject_kind
         and prev.subject_id = mine.subject_id and prev.id < mine.id
       join claims old on old.call_id = prev.id and old.reextract is not null and old.status = 'retracted'
       where mine.id = c.call_id) as reread
     from claims c where c.id = $1`, [id])).rows[0];
  const edges = (await db.query(
    `select e.id::text, e.rel, case when mine then e.dst_kind || ':' || e.dst_id else e.src_kind || ':' || e.src_id end as other,
            coalesce(en.name, ev.name, oc.statement) as name
     from edges e cross join lateral (select e.src_kind = 'claim' and e.src_id = $1 as mine) m
     left join entities en on en.id = case when mine then e.dst_id else e.src_id end
     left join events ev on (case when mine then e.dst_kind else e.src_kind end) = 'event' and ev.id::text = (case when mine then e.dst_id else e.src_id end)
     left join claims oc on (case when mine then e.dst_kind else e.src_kind end) = 'claim' and oc.id::text = (case when mine then e.dst_id else e.src_id end)
     where e.retracted_at is null and e.rel <> 'evidenced_by'
       and ((e.src_kind = 'claim' and e.src_id = $1) or (e.dst_kind = 'claim' and e.dst_id = $1))
     order by e.id`, [id])).rows;
  const spans = (await db.query(
    `select sp.id::text, sp.text, ep.kind = 'stream' as stream, sp.voice_label, sp.person_id, sp.noise
     from edges ev join spans sp on sp.id::text = ev.dst_id join episodes ep on ep.id = sp.episode_id
     where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.src_id = $1 and ev.dst_kind = 'span' and ev.retracted_at is null
     order by sp.id`, [id])).rows;
  const similar = (await db.query(
    `select o.id::text from claims c join claims o on o.id <> c.id and o.status = 'live'
     where c.id = $1
       and o.first_said_at between c.first_said_at - make_interval(days => $2) and c.first_said_at + make_interval(days => $2)
       and similarity(o.statement, c.statement) >= $3
       and exists (select 1 from edges x join edges y on y.dst_kind = 'entity' and y.dst_id = x.dst_id
                   where x.rel = 'about' and x.src_kind = 'claim' and x.src_id = c.id::text and x.retracted_at is null
                     and y.rel = 'about' and y.src_kind = 'claim' and y.src_id = o.id::text and y.retracted_at is null)
       and not exists (select 1 from edges l where l.rel in ('supports', 'attacks') and l.retracted_at is null
                       and ((l.src_id = c.id::text and l.dst_id = o.id::text) or (l.src_id = o.id::text and l.dst_id = c.id::text)))
     order by similarity(o.statement, c.statement) desc, o.id limit $4`, [id, WINDOW_DAYS, MIN_STATEMENT_SIM, MAX_SIMILAR])).rows;
  const speakers = (await db.query(
    `select distinct ss.entity_id as id, en.name from spans sp join episodes ep on ep.id = sp.episode_id
     join stream_speakers ss on ss.session_id::text = ep.stream_session_id and ss.entity_id is not null and ss.retracted_at is null
     join entities en on en.id = ss.entity_id
     where sp.id = any($1::bigint[]) order by 1`, [spans.filter((s) => s.stream).map((s) => s.id)])).rows;
  return { kind: 'claim', card, reextract, reread, failed, note, edges, spans, similar: (await Promise.all(similar.map((r) => loadCard(db, r.id)))) as ClaimCard[], speakers };
}

async function side(db: Db, id: string): Promise<Side> {
  return (await db.query(
    `select id, name, type, meta->>'origin' as origin,
       (select count(*)::int from edges where retracted_at is null and rel in ('voices', 'about') and ((src_kind = 'entity' and src_id = $1) or (dst_kind = 'entity' and dst_id = $1))) as uses
     from entities where id = $1`, [id])).rows[0];
}

/** Claim cases (newest failing claims first), then look-alike entity pairs, `limit` in all. */
export async function pendingCases(db: Db, version: string, limit: number): Promise<Case[]> {
  const claims = (await db.query(
    `select * from (
       select distinct on (c.id) c.id, c.id::text as cid, m.example->'failed' as failed, coalesce(m.example->>'note', '') as note
       from memories m join claims c on c.call_id::text = m.example->>'call_id' and c.statement = m.example->>'statement'
       where m.origin = 'review' and c.status = 'live' and c.reextract is null and ${NOT_DONE('claim', 'c.id::text')}
       order by c.id, m.id desc) x
     order by id desc limit $2`, [version, limit])).rows;
  const out: Case[] = [];
  for (const r of claims) out.push(await claimCase(db, r.cid, r.failed, r.note));
  if (out.length >= limit) return out;
  // An agent- or person-made entity (meta.origin) against any canonical entity of its type; registry twins are separate on purpose.
  const pairs = (await db.query(
    `select least(a.id, b.id) as lo, greatest(a.id, b.id) as hi from entities a join entities b on b.type = a.type and b.id <> a.id
     where a.meta ? 'origin' and (not b.meta ? 'origin' or a.id < b.id)
       and (similarity(a.name, b.name) >= $3 or word_similarity(a.name, b.name) >= $4 or word_similarity(b.name, a.name) >= $4)
       and not exists (select 1 from entity_canonical x where x.id in (a.id, b.id))
       and ${NOT_DONE('pair', `least(a.id, b.id) || '|' || greatest(a.id, b.id)`)}
     order by 1, 2 limit $2`, [version, limit - out.length, MIN_ENTITY_SIM, MIN_ENTITY_WORD_SIM])).rows;
  for (const p of pairs) out.push({ kind: 'entities', a: await side(db, p.lo), b: await side(db, p.hi) });
  return out;
}

/** The static checks: an edit must name things in its case and keep to the rules. Each reason starts with the edit's name. */
export function checkEdit(c: Case, e: ProposedEdit): string[] {
  const out: string[] = [];
  const no = (why: string) => out.push(`${e.edit}: ${why}`);
  if (!EDITS.includes(e.edit)) return [`${e.edit}: unknown edit`];
  if (c.kind === 'claim') {
    if (!CLAIM_EDITS.includes(e.edit)) return [`${e.edit}: not an edit for a claim case`];
    const span = c.spans.find((s) => s.id === e.span_id);
    switch (e.edit) {
      case 'retract_edge': {
        const edge = c.edges.find((x) => x.id === e.edge_id);
        if (!edge) no('edge not in case');
        else if (!RETRACTABLE.includes(edge.rel)) no(`${edge.rel} edges are not retracted this way`);
        else if (edge.rel === 'about') {
          if (edge.other === `entity:${c.card.stance_entity_id}`) no('cannot retract stance entity');
          else if (!c.failed.includes('entities')) no('about retracted but entities did not fail');
          else if (c.edges.filter((x) => x.rel === 'about').length < 2) no('last about of the claim');
        }
        break;
      }
      case 'merge_claims': {
        const other = c.similar.find((s) => s.id === e.claim_id);
        if (!other) no('claim not in case');
        else out.push(...checkPair({ verdict: 'same', reason: '' }, c.card, other).map((r) => `${e.edit}: ${r}`));
        break;
      }
      case 'mark_span_noise':
        if (!span) no('span not in case');
        else if (!NOISE_LABELS.includes(e.label as never) || e.label === 'conversation') no(`label ${e.label} is not a noise label (conversation is not noise)`);
        else if (span.noise === e.label) no(`span is already ${e.label}`);
        break;
      case 'reextract_claim':
        if (c.reextract) no('claim is already marked');
        else if (c.reread) no('its source was already re-read once');
        break;
      case 'reassign_span_speaker':
        if (!span) no('span not in case');
        else if (!span.stream) no('span is not a stream turn');
        else if (e.to !== null && !c.speakers.some((s) => s.id === e.to)) no(`${e.to} is not a speaker of this stream`);
        else if (e.to === span.person_id) no(`span is already ${e.to ?? 'nobody'}`);
        break;
    }
  } else {
    const ids = [c.a.id, c.b.id];
    if (e.edit === 'add_alias') {
      if (!ids.includes(e.entity_id ?? '') || !ids.includes(e.to ?? '') || e.entity_id === e.to) no('entity not in case');
    } else if (e.edit === 'rename_entity') {
      const name = (e.name ?? '').trim();
      if (!ids.includes(e.entity_id ?? '')) no('entity not in case');
      else if (name.length < 2 || name.length > 80) no('a name is 2 to 80 characters');
      else if (name === [c.a, c.b].find((x) => x.id === e.entity_id)!.name) no('name is unchanged');
    } else no('not an edit for an entities case');
  }
  return out;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const cardLines = (c: ClaimCard) => [
  `Statement: ${c.statement}`,
  `Stance: ${stanceLine(c)}; certainty: ${c.certainty}; target: ${c.target ?? 'none'}; condition: ${c.condition ?? 'none'}; first said ${day(c.first_said_at)}`,
  `Prediction: ${c.prediction ? JSON.stringify(c.prediction) : 'none'}`,
];

export function cleanMessage(c: Case): string {
  if (c.kind === 'entities') {
    const line = (s: Side) => `- ${s.id} | ${s.name} | ${s.type} | made by: ${s.origin ?? 'registry'} | ${s.uses} links`;
    return ['Case: entities', 'Two entities with similar names:', line(c.a), line(c.b)].join('\n');
  }
  return [
    `Case: claim ${c.card.id}`,
    ...cardLines(c.card),
    `Review failed: ${c.failed.join(', ')}`,
    `Review note: ${c.note || 'none'}`,
    `Source already re-read once: ${c.reread ? 'yes (reextract_claim is not available)' : 'no'}`,
    'Edges (id | rel | other end | name):',
    ...c.edges.map((e) => `- ${e.id} | ${e.rel} | ${e.other} | ${e.name ?? ''}`),
    'Evidence spans (id | kind | voice | speaker | noise | text):',
    ...c.spans.map((s) => `- ${s.id} | ${s.stream ? 'stream' : 'article'} | ${s.voice_label ?? '-'} | ${s.person_id ?? '-'} | ${s.noise ?? '-'} | ${s.text}`),
    'Similar live claims:',
    ...(c.similar.length ? c.similar.flatMap((s) => [`- claim ${s.id}`, ...cardLines(s).map((l) => `  ${l}`), `  Entities: ${s.entities.join(', ')}`]) : ['(none)']),
    'Speakers of this stream:',
    ...(c.speakers.length ? c.speakers.map((s) => `- ${s.id} | ${s.name}`) : ['(none)']),
  ].join('\n');
}

const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });

export async function cleanAgent(version: string = CLEAN_PROMPT, prompt?: Prompt): Promise<Agent<Case, ProposedEdit[], { proposals: string[] }>> {
  return {
    id: 'clean',
    model: 'sonnet',
    prompt: prompt ?? await loadPrompt('clean', version),
    schema: () => ({
      type: 'object', additionalProperties: false, required: ['edits'],
      properties: {
        edits: {
          type: 'array', maxItems: MAX_EDITS,
          items: {
            type: 'object', additionalProperties: false,
            required: ['edit', 'edge_id', 'claim_id', 'span_id', 'entity_id', 'to', 'label', 'name', 'reason'],
            properties: {
              edit: { type: 'string', enum: EDITS },
              edge_id: nullable({ type: 'string' }), claim_id: nullable({ type: 'string' }), span_id: nullable({ type: 'string' }),
              entity_id: nullable({ type: 'string' }), to: nullable({ type: 'string' }), label: nullable({ type: 'string', enum: ['promo', 'prompting', 'replay', 'other'] }),
              name: nullable({ type: 'string', maxLength: 80 }),
              reason: { type: 'string', minLength: 1, maxLength: 300 },
            },
          },
        },
      },
    }),
    message: cleanMessage,
    parse: (output) => {
      const o = output as { edits?: unknown } | null;
      if (!Array.isArray(o?.edits)) throw new Error('no edits array');
      if (o.edits.length > MAX_EDITS) throw new Error(`more than ${MAX_EDITS} edits`);
      return o.edits as ProposedEdit[];
    },
    // Stores every proposal; nothing in the graph changes here. cleanOnce applies the auto ones after, each in its own transaction.
    store: async (tx, callId, c, edits) => {
      const proposals: string[] = [];
      for (const e of edits) {
        const dropped = checkEdit(c, e);
        const status = dropped.length ? 'dropped' : AUTO.includes(e.edit) ? 'applied' : 'pending';
        const { reason, ...args } = e;
        const r = await tx.query(
          `insert into proposals (call_id, edit, args, reason, status, dropped) values ($1, $2, $3, $4, $5, $6) returning id::text`,
          [callId, e.edit, { ...args, case: subjectOf(c).id }, reason, status, dropped]);
        proposals.push(r.rows[0].id);
      }
      return { proposals };
    },
  };
}

/** Runs one proposal's edit. Success links its revision; a throw drops it with the message. */
export async function applyProposal(db: Db, id: string, actor: string): Promise<{ status: 'applied' | 'dropped'; reasons: string[] }> {
  const p = (await db.query('select id, call_id::text, edit, args, reason from proposals where id = $1', [id])).rows[0];
  if (!p) throw new Error(`no proposal ${id}`);
  const a: Actor = { actor, reason: p.reason, call_id: p.call_id };
  const x = p.args;
  try {
    const r = await (async () => {
      switch (p.edit as EditName) {
        case 'retract_edge': return retractEdge(db, x.edge_id, a);
        case 'merge_claims': return mergeClaims(db, x.case, x.claim_id, a);
        case 'mark_span_noise': return markNoise(db, x.span_id, x.label, a);
        case 'reextract_claim': return markReextract(db, x.case, a);
        case 'reassign_span_speaker': return reassignSpan(db, x.span_id, x.to, a);
        case 'add_alias': return addAlias(db, x.entity_id, x.to, a);
        case 'rename_entity': return renameEntity(db, x.entity_id, x.name, a);
      }
    })();
    await db.query(`update proposals set status = 'applied', revision_id = $2, decided_by = $3, decided_at = now() where id = $1`, [id, r.revisionId, actor]);
    return { status: 'applied', reasons: [] };
  } catch (err) {
    const reasons = [`${p.edit}: ${(err as Error).message}`];
    await db.query(`update proposals set status = 'dropped', dropped = $2, decided_by = $3, decided_at = now() where id = $1`, [id, reasons, actor]);
    return { status: 'dropped', reasons };
  }
}

/** A person approves (runs the edit, its checks again) or rejects a proposal that waits for them. */
export async function decideProposal(db: Db, id: string, verdict: 'approve' | 'reject', a: Actor) {
  if (!a.reason.trim()) throw new Error('a decision needs a reason');
  const p = (await db.query('select status from proposals where id = $1', [/^\d+$/.test(id) ? id : null])).rows[0];
  if (p?.status !== 'pending') throw new Error(`proposal ${id} is not pending`);
  if (verdict === 'approve') return applyProposal(db, id, a.actor);
  await db.query(`update proposals set status = 'rejected', dropped = $2, decided_by = $3, decided_at = now() where id = $1`,
    [id, [`rejected: ${a.reason}`], a.actor]);
  return { status: 'rejected' as const, reasons: [a.reason] };
}

export type CleanSummary = {
  cases: number; calls: number; errors: number; proposed: number; applied: number; pending: number; dropped: number; cost_usd: number; reextract: ReextractSummary;
};

export async function cleanOnce(
  db: Db, { limit = 10, run, version = CLEAN_PROMPT, prompt }: { limit?: number; run?: RunClaude; version?: string; prompt?: Prompt } = {},
): Promise<CleanSummary> {
  const v = prompt?.version ?? version;
  const cases = await pendingCases(db, v, limit);
  const sum: CleanSummary = { cases: cases.length, calls: 0, errors: 0, proposed: 0, applied: 0, pending: 0, dropped: 0, cost_usd: 0, reextract: undefined! };
  const agent = cases.length ? await cleanAgent(v, prompt) : null;
  for (const c of cases) {
    const r = await runAgent(db, agent!, subjectOf(c), c, run);
    sum.calls++;
    sum.cost_usd += r.meta.cost_usd ?? 0;
    if (r.error) {
      sum.errors++;
      console.log(`clean ${subjectOf(c).id} -> ERROR ${r.error}`);
      continue;
    }
    for (const id of r.result!.proposals) {
      const p = (await db.query('select status from proposals where id = $1', [id])).rows[0];
      if (p.status === 'applied') await applyProposal(db, id, 'clean');
    }
    const rows = (await db.query('select edit, status, dropped from proposals where call_id = $1 order by id', [r.callId])).rows;
    sum.proposed += rows.length;
    for (const p of rows) sum[p.status as 'applied' | 'pending' | 'dropped']++;
    console.log(`clean ${subjectOf(c).kind} ${subjectOf(c).id} -> ${rows.length ? rows.map((p) => `${p.edit} ${p.status}${p.dropped.length ? ` (${p.dropped.join('; ')})` : ''}`).join(', ') : 'no edits'}`);
  }
  sum.reextract = await reextractOnce(db, { run });
  sum.cost_usd += sum.reextract.cost_usd;
  return sum;
}
