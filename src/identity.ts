import type pg from 'pg';
import { transaction, type Db } from './db/pool.ts';
import { canonical } from './registry.ts';

// Typed identity edits. A person runs them from the CLI; phase 6's cleaning agent calls the same functions with its
// own actor and call id. Each edit writes one `revisions` row in the same transaction as the change.
export type Actor = { actor: string; reason: string; call_id?: string | null };

export const revise = (tx: pg.PoolClient, a: Actor, edit: string, table: string, id: string, before: unknown, after: unknown) =>
  tx.query(
    `insert into revisions (edit, target_table, target_id, before, after, actor, call_id, reason) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [edit, table, id, JSON.stringify(before), JSON.stringify(after), a.actor, a.call_id ?? null, a.reason],
  ).then((r) => String(r.rows[0].id));

const ids = (r: pg.QueryResult) => r.rows.map((row) => String(row.id));

// Joins `from` to the entity it is the same as. Readers already follow alias_of, but what people see (who voices a
// claim, who speaks a turn) is moved too, so `from` is left with nothing; retractAlias moves exactly that back.
export async function addAlias(db: Db, from: string, to: string, a: Actor & { name?: string }) {
  return transaction(db, async (tx) => {
    const target = await canonical(tx, to);
    const found = new Map((await tx.query('select id, type from entities where id = any($1)', [[from, target]])).rows.map((r) => [r.id, r.type]));
    if (!found.has(from)) throw new Error(`no entity ${from}`);
    if (!found.has(target)) {
      if (!a.name) throw new Error(`no entity ${target}: pass --name to create it`);
      await tx.query(`insert into entities (id, type, name, meta) values ($1, $2, $3, '{"origin":"human"}')`, [target, found.get(from), a.name]);
    } else if (found.get(target) !== found.get(from)) throw new Error(`type: ${from} is ${found.get(from)}, ${target} is ${found.get(target)}`);
    if (target === from) throw new Error(`cycle: ${to} is already ${from}`);
    const existing = (await tx.query(`select dst_id from edges where rel = 'alias_of' and src_id = $1 and retracted_at is null`, [from])).rows[0];
    if (existing) throw new Error(`${from} is already an alias of ${existing.dst_id}`);

    const edgeId = String((await tx.query(
      `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
       values ('entity', $1, 'alias_of', 'entity', $2, 1, $3, $4) returning id`,
      [from, target, JSON.stringify({ reason: a.reason, actor: a.actor }), a.call_id ?? null])).rows[0].id);
    const spans = ids(await tx.query('update spans set person_id = $2 where person_id = $1 returning id', [from, target]));
    const speakers = (await tx.query('update stream_speakers set entity_id = $2 where entity_id = $1 returning session_id, label', [from, target]))
      .rows.map((r) => [r.session_id, r.label]);
    const moving = `rel in ('voices', 'about') and retracted_at is null and ((src_kind = 'entity' and src_id = $1) or (dst_kind = 'entity' and dst_id = $1))`;
    const added = ids(await tx.query(
      `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
       select src_kind, case when src_kind = 'entity' and src_id = $1 then $2 else src_id end, rel,
              dst_kind, case when dst_kind = 'entity' and dst_id = $1 then $2 else dst_id end, confidence, meta || jsonb_build_object('alias_from', $1::text), call_id
       from edges where ${moving}
       on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing returning id`, [from, target]));
    const retracted = ids(await tx.query(`update edges set retracted_at = now() where ${moving} returning id`, [from]));
    const revisionId = await revise(tx, a, 'add_alias', 'edges', edgeId, { spans, speakers, edges: retracted }, { edges: added });
    return { edgeId, revisionId, moved: { spans: spans.length, speakers: speakers.length, edges: retracted.length } };
  });
}

// Undoes addAlias: retracts the alias and the edges it added, brings back the edges it retracted, and points the spans
// and speaker rows it moved back at `from` where nothing has moved them since.
export async function retractAlias(db: Db, from: string, a: Actor): Promise<boolean> {
  return transaction(db, (tx) => retractAliasTx(tx, from, a));
}

export async function retractAliasTx(tx: pg.PoolClient, from: string, a: Actor): Promise<boolean> {
  {
    const edge = (await tx.query(`select id, dst_id from edges where rel = 'alias_of' and src_id = $1 and retracted_at is null`, [from])).rows[0];
    if (!edge) return false;
    const rev = (await tx.query(
      `select id, before, after from revisions where target_table = 'edges' and target_id = $1 and undone_at is null order by id desc limit 1`,
      [String(edge.id)])).rows[0];
    await tx.query('update edges set retracted_at = now() where id = $1', [edge.id]);
    if (rev) {
      const { spans, speakers, edges } = rev.before as { spans: string[]; speakers: [string, string][]; edges: string[] };
      await tx.query('update edges set retracted_at = now() where id = any($1) and retracted_at is null', [rev.after.edges]);
      await tx.query(
        `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
         select src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id from edges where id = any($1)
         on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing`, [edges]);
      await tx.query('update spans set person_id = $1 where id = any($2) and person_id = $3', [from, spans, edge.dst_id]);
      for (const [session, label] of speakers) {
        await tx.query('update stream_speakers set entity_id = $1 where session_id = $2 and label = $3 and entity_id = $4', [from, session, label, edge.dst_id]);
        // A print the target got from this voice while the alias stood is not the target's voice; storeVoiceprints rebuilds the right one.
        await tx.query('delete from voiceprints where person_id = $1 and session = $2 and label = $3', [edge.dst_id, session, label]);
      }
      await tx.query('update revisions set undone_at = now() where id = $1', [rev.id]);
    }
    await revise(tx, a, 'retract_alias', 'edges', String(edge.id), { alias_of: [from, edge.dst_id], revision: rev?.id ?? null }, null);
    return true;
  }
}

// A voice was linked to the wrong person. Its turns move to `to` (or to nobody), the voices edges of the claims it
// spoke move with them, and those claims are marked for re-extraction; nothing is re-run. The row is locked: method
// 'human', or retracted, so no later pass links the voice again.
export async function retractSpeaker(db: Db, session: string, label: string, a: Actor & { to?: string | null }) {
  return transaction(db, async (tx) => {
    const row = (await tx.query('select * from stream_speakers where session_id = $1 and label = $2 for update', [session, label])).rows[0];
    if (!row?.entity_id || row.retracted_at) throw new Error(`no linked speaker ${label} in session ${session}`);
    const old: string = row.entity_id;
    let to: string | null = null;
    let name: string | null = null;
    if (a.to) {
      to = await canonical(tx, a.to);
      name = (await tx.query(`select name from entities where id = $1 and type = 'person'`, [to])).rows[0]?.name;
      if (!name) throw new Error(`no person ${to}`);
      await tx.query(
        `update stream_speakers set entity_id = $3, name = $4, role = null, method = 'human', confidence = 1, evidence = $5, call_id = $6, updated_at = now()
         where session_id = $1 and label = $2`, [session, label, to, name, a.reason, a.call_id ?? null]);
    } else {
      await tx.query('update stream_speakers set entity_id = null, retracted_at = now(), updated_at = now() where session_id = $1 and label = $2', [session, label]);
    }
    const spans = (await tx.query(
      `update spans sp set person_id = $4, person_confidence = case when $4::text is null then null else 1 end,
         person_evidence = case when $4::text is null then null else $5 end, person_call_id = $6
       from episodes e, spans was where was.id = sp.id and e.id = sp.episode_id and e.kind = 'stream' and e.stream_session_id = $1 and sp.voice_label = $2 and sp.person_id = $3
       returning sp.id::text as id, was.person_confidence, was.person_evidence, was.person_call_id::text`, [session, label, old, to, a.reason, a.call_id ?? null])).rows;
    const why = `speaker ${label} of ${session} retracted from ${old}: ${a.reason}`;
    const moved = await moveSpanVoices(tx, spans.map((sp) => sp.id), old, to, why, a);
    // Prints stored under an alias of the old person are read as theirs, so they go too.
    const prints = (await tx.query(
      `delete from voiceprints where session = $2 and (person_id = $1 or person_id in (select id from entity_canonical where canonical = $1)) returning *`,
      [old, session])).rows;
    await revise(tx, a, 'retract_speaker', 'stream_speakers', `${session}:${label}`,
      { row, spans: spans.map((sp) => sp.id), span_rows: spans, edges: moved.retracted, voiceprints: prints },
      { entity_id: to, name, retracted: !to, edges: moved.added, reextract: moved.claims, reextract_reason: why });
    return { spans: spans.length, voices: moved.retracted.length, claims: moved.claims.length };
  });
}

// Spans in `spans` now speak for `to` instead of `old` (null: nobody was linked). Every claim (live or merged) citing one of them as primary evidence
// loses old's voice, unless old still speaks another primary span of it, and gains to's. A voice on a claim that cites the
// span only through a merge copy carries that copy's merged_from, so undoing the merge takes it away too. Live claims are
// marked for re-extraction with `why`; `claims` lists them.
export async function moveSpanVoices(tx: pg.PoolClient, spans: string[], old: string | null, to: string | null, why: string, a: Actor) {
  const cited = (await tx.query(
    `select ev.src_id as claim, c.status, bool_and(ev.meta ? 'merged_from') as copied, min(ev.meta->>'merged_from') as merged_from
     from edges ev join claims c on c.id::text = ev.src_id
     where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.dst_kind = 'span' and ev.dst_id = any($1)
       and ev.meta->>'attribution' = 'primary' and ev.retracted_at is null
     group by 1, 2 order by 1`, [spans])).rows;
  const all = cited.map((r) => r.claim);
  const retracted = ids(await tx.query(
    `update edges v set retracted_at = now() where v.rel = 'voices' and v.src_kind = 'entity' and v.src_id = $1 and v.dst_kind = 'claim'
       and v.dst_id = any($2) and v.retracted_at is null
       and not exists (select 1 from edges ev join spans s on s.id::text = ev.dst_id
                       where ev.rel = 'evidenced_by' and ev.src_kind = 'claim' and ev.src_id = v.dst_id and ev.dst_kind = 'span'
                         and ev.meta->>'attribution' = 'primary' and ev.retracted_at is null and s.person_id = $1)
     returning id`, [old, all]));
  const added: string[] = [];
  if (to) {
    for (const r of cited) {
      const meta = { reassigned_from: old, ...(r.copied ? { merged_from: r.merged_from } : {}) };
      added.push(...ids(await tx.query(
        `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id) values ('entity', $1, 'voices', 'claim', $2, 1, $3, $4)
         on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing returning id`,
        [to, r.claim, JSON.stringify(meta), a.call_id ?? null])));
    }
  }
  // Only claims whose own source cites the span are re-read; a survivor citing it through a merge copy came from elsewhere.
  // A flag set earlier (by another edit) is kept, and `claims` lists only the flags set here, so an undo clears only those.
  const claims = ids(await tx.query(
    `update claims set reextract = $2 where id::text = any($1) and status = 'live' and reextract is null returning id`,
    [cited.filter((r) => !r.copied).map((r) => r.claim), why]));
  return { claims, retracted, added };
}
