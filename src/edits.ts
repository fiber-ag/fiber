import type pg from 'pg';
import { transaction, type Db } from './db/pool.ts';
import { moveSpanVoices, retractAliasTx, revise, type Actor } from './identity.ts';
import { canonical } from './registry.ts';
import { checkPair, loadCard, mergePair, unmerge } from './pipeline/resolve.ts';

// Typed edits to the graph. A person runs them from the CLI, and the clean agent through proposals; both pass an Actor.
// Each edit checks its preconditions (throwing a short reason), changes the graph and writes one revision in the same
// transaction. undoRevision applies a revision's `before` to what is still as the edit left it.

export const NOISE_LABELS = ['conversation', 'promo', 'prompting', 'replay', 'other'] as const;
export type NoiseLabel = (typeof NOISE_LABELS)[number];
export const RETRACTABLE = ['about', 'supports', 'attacks', 'refers_to'];

type Done = { revisionId: string };
const ids = (r: pg.QueryResult) => r.rows.map((row) => String(row.id));

/** Joins two live claims under the same-claim rule; the earlier one (lower id on a tie) survives. */
export async function mergeClaims(db: Db, x: string, y: string, a: Actor): Promise<Done & { survivor: string; loser: string }> {
  return transaction(db, async (tx) => {
    const live = await tx.query(`select id from claims where id::text = any($1) and status = 'live' for update`, [[x, y]]);
    if (x === y || live.rowCount !== 2) throw new Error(`merge: claims ${x} and ${y} are not both live`);
    const [s, l] = [(await loadCard(tx, x))!, (await loadCard(tx, y))!]
      .sort((p, q) => p.first_said_at.getTime() - q.first_said_at.getTime() || Number(p.id) - Number(q.id));
    const bad = checkPair({ verdict: 'same', reason: '' }, s, l);
    if (bad.length) throw new Error(`merge: ${bad.join('; ')}`);
    const linked = await tx.query(
      `select 1 from edges where rel in ('supports', 'attacks') and src_kind = 'claim' and dst_kind = 'claim' and retracted_at is null
       and src_id = any($1) and dst_id = any($1)`, [[x, y]]);
    if (linked.rowCount) throw new Error(`merge: claims ${x} and ${y} support or attack each other`);
    const edges = await mergePair(tx, a.call_id ?? null, s, l, 'same');
    const sameAs = (await tx.query(`select id::text from edges where rel = 'same_as' and src_id = $1 and retracted_at is null`, [l.id])).rows[0].id;
    const revisionId = await revise(tx, a, 'merge_claims', 'claims', l.id, { status: 'live' }, { same_as: sameAs, survivor: s.id, edges });
    return { revisionId, survivor: s.id, loser: l.id };
  });
}

/** Retracts one wrong link of a claim. Identity, evidence and merge edges have their own edits. */
export async function retractEdge(db: Db, edgeId: string, a: Actor): Promise<Done> {
  return transaction(db, async (tx) => {
    const e = (await tx.query('select * from edges where id = $1 and retracted_at is null for update', [edgeId])).rows[0];
    if (!e) throw new Error(`retract: no active edge ${edgeId}`);
    if (!RETRACTABLE.includes(e.rel)) throw new Error(`retract: ${e.rel} edges are not retracted this way`);
    if (e.rel === 'about') {
      const n = (await tx.query(`select count(*)::int n from edges where rel = 'about' and src_kind = 'claim' and src_id = $1 and retracted_at is null`, [e.src_id])).rows[0].n;
      if (n < 2) throw new Error(`retract: edge ${edgeId} is the last about of claim ${e.src_id}`);
    }
    await tx.query('update edges set retracted_at = now() where id = $1', [edgeId]);
    return { revisionId: await revise(tx, a, 'retract_edge', 'edges', String(edgeId), e, null) };
  });
}

export async function renameEntity(db: Db, id: string, name: string, a: Actor): Promise<Done> {
  return transaction(db, async (tx) => {
    const was = (await tx.query('select name from entities where id = $1 for update', [id])).rows[0];
    if (!was) throw new Error(`rename: no entity ${id}`);
    const next = name.trim();
    if (next.length < 2 || next.length > 80) throw new Error('rename: a name is 2 to 80 characters');
    if (next === was.name) throw new Error(`rename: ${id} is already called ${next}`);
    await tx.query('update entities set name = $2 where id = $1', [id, next]);
    return { revisionId: await revise(tx, a, 'rename_entity', 'entities', id, { name: was.name }, { name: next }) };
  });
}

/** One stream turn was said by `to` (or by nobody known). Its claims' voices move, and live ones are marked for re-extraction. */
export async function reassignSpan(db: Db, spanId: string, to: string | null, a: Actor): Promise<Done> {
  return transaction(db, async (tx) => {
    const sp = (await tx.query(
      `select sp.person_id, sp.person_confidence, sp.person_evidence, sp.person_call_id::text, e.kind from spans sp join episodes e on e.id = sp.episode_id
       where sp.id = $1 for update of sp`, [spanId])).rows[0];
    if (!sp) throw new Error(`speaker: no span ${spanId}`);
    if (sp.kind !== 'stream') throw new Error(`speaker: span ${spanId} is not a stream turn`);
    let person: string | null = null;
    if (to) {
      person = await canonical(tx, to);
      if (!(await tx.query(`select 1 from entities where id = $1 and type = 'person'`, [person])).rowCount) throw new Error(`speaker: no person ${person}`);
    }
    if (person === sp.person_id) throw new Error(`speaker: span ${spanId} is already ${person ?? 'nobody'}`);
    await tx.query(
      `update spans set person_id = $2, person_confidence = case when $2::text is null then null else 1 end,
         person_evidence = case when $2::text is null then null else $3 end, person_call_id = $4 where id = $1`,
      [spanId, person, a.reason, a.call_id ?? null]);
    const why = `span ${spanId} reassigned from ${sp.person_id ?? 'nobody'}: ${a.reason}`;
    const moved = await moveSpanVoices(tx, [spanId], sp.person_id, person, why, a);
    const { kind: _, ...before } = sp;
    return {
      revisionId: await revise(tx, a, 'reassign_span', 'spans', spanId, { ...before, edges: moved.retracted },
        { person_id: person, edges: moved.added, reextract: moved.claims, reextract_reason: why }),
    };
  });
}

/** A turn that is not conversation. Claims it was evidence for are marked for re-extraction, which leaves it out. */
export async function markNoise(db: Db, spanId: string, label: NoiseLabel, a: Actor): Promise<Done> {
  return transaction(db, async (tx) => {
    if (!NOISE_LABELS.includes(label)) throw new Error(`noise: unknown label ${label}`);
    const sp = (await tx.query('select noise, noise_call_id::text from spans where id = $1 for update', [spanId])).rows[0];
    if (!sp) throw new Error(`noise: no span ${spanId}`);
    if (sp.noise === label) throw new Error(`noise: span ${spanId} is already ${label}`);
    await tx.query('update spans set noise = $2, noise_call_id = $3 where id = $1', [spanId, label, a.call_id ?? null]);
    const why = `span ${spanId} marked ${label}: ${a.reason}`;
    // As in moveSpanVoices: only claims citing the span from their own source, and an earlier flag is kept.
    const claims = label === 'conversation' || (sp.noise !== 'conversation' && sp.noise !== null) ? [] : ids(await tx.query(
      `update claims c set reextract = $2 where c.status = 'live' and c.reextract is null and c.id::text in (
         select src_id from edges where rel = 'evidenced_by' and src_kind = 'claim' and dst_kind = 'span' and dst_id = $1
           and retracted_at is null and not meta ? 'merged_from')
       returning c.id`, [spanId, why]));
    return { revisionId: await revise(tx, a, 'mark_noise', 'spans', spanId, sp, { noise: label, reextract: claims, reextract_reason: why }) };
  });
}

/** Asks the re-extraction pass to read this claim's source again. */
export async function markReextract(db: Db, claimId: string, a: Actor): Promise<Done> {
  return transaction(db, async (tx) => {
    const c = (await tx.query('select status, reextract from claims where id = $1 for update', [claimId])).rows[0];
    if (!c || c.status !== 'live') throw new Error(`reextract: claim ${claimId} is not live`);
    if (c.reextract) throw new Error(`reextract: claim ${claimId} is already marked`);
    await tx.query('update claims set reextract = $2 where id = $1', [claimId, a.reason]);
    return { revisionId: await revise(tx, a, 'reextract_claim', 'claims', claimId, { reextract: null }, { reextract: a.reason }) };
  });
}

// Puts back the speaker edges an edit retracted (as copies) and retracts the ones it added; clears the reextract flags it set
// on claims that still carry them and have not been re-extracted yet.
async function restoreVoices(tx: pg.PoolClient, before: { edges?: string[] }, after: { edges?: string[]; reextract?: string[]; reextract_reason?: string }) {
  await tx.query('update edges set retracted_at = now() where id = any($1) and retracted_at is null', [after.edges ?? []]);
  await tx.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
     select src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id from edges where id = any($1)
     on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing`, [before.edges ?? []]);
  await tx.query(`update claims set reextract = null where id::text = any($1) and status = 'live' and reextract = $2`, [after.reextract ?? [], after.reextract_reason ?? null]);
}

/** Undoes one revision. Refuses an undo, an undone revision, and one with a later live revision on the same target. */
export async function undoRevision(db: Db, id: string, a: Actor): Promise<Done> {
  return transaction(db, async (tx) => {
    if (!/^\d+$/.test(id)) throw new Error(`undo: no revision ${id}`);
    const rev = (await tx.query('select * from revisions where id = $1 for update', [id])).rows[0];
    if (!rev) throw new Error(`undo: no revision ${id}`);
    if (rev.undone_at) throw new Error(`undo: revision ${id} is already undone`);
    if (rev.edit === 'undo' || rev.edit === 'retract_alias') throw new Error(`undo: revision ${id} is itself an undo; make the edit again instead`);
    const later = (await tx.query(
      `select id from revisions where target_table = $1 and target_id = $2 and id > $3 and undone_at is null and edit not in ('undo', 'retract_alias')
       order by id limit 1`, [rev.target_table, rev.target_id, id])).rows[0];
    if (later) throw new Error(`undo: later revision ${later.id} on ${rev.target_table} ${rev.target_id}; undo it first`);
    const { before, after } = rev;
    // An edit that flagged claims for re-extraction cannot be undone once they were re-read: the claims they became came
    // from the edited source. Undo the claims' replacement by hand, or make the opposite edit.
    if (after?.reextract?.length && ['reassign_span', 'retract_speaker', 'mark_noise'].includes(rev.edit)) {
      const gone = (await tx.query(`select id from claims where id::text = any($1) and status = 'retracted'`, [after.reextract])).rows;
      if (gone.length) throw new Error(`undo: claims ${gone.map((r) => r.id).join(', ')} were already re-extracted`);
    }

    switch (rev.edit) {
      case 'add_alias': {
        const edge = (await tx.query(`select src_id from edges where id = $1 and retracted_at is null`, [rev.target_id])).rows[0];
        if (!edge) throw new Error(`undo: alias edge ${rev.target_id} is no longer active`);
        // retractAliasTx marks this revision undone and writes the retract_alias revision itself.
        await retractAliasTx(tx, edge.src_id, a);
        const r = (await tx.query(`select id::text from revisions where edit = 'retract_alias' and target_id = $1 order by id desc limit 1`, [rev.target_id])).rows[0];
        return { revisionId: r.id };
      }
      case 'merge_claims':
        if (!(await unmerge(tx, after.same_as))) throw new Error(`undo: merge of claim ${rev.target_id} is already gone`);
        break;
      case 'retract_edge':
        await tx.query(
          `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id) values ($1, $2, $3, $4, $5, $6, $7, $8)
           on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing`,
          [before.src_kind, before.src_id, before.rel, before.dst_kind, before.dst_id, before.confidence, { ...before.meta, restored_from: before.id }, before.call_id]);
        break;
      case 'rename_entity':
        await tx.query('update entities set name = $2 where id = $1 and name = $3', [rev.target_id, before.name, after.name]);
        break;
      case 'reassign_span':
        await tx.query(
          `update spans set person_id = $2, person_confidence = $3, person_evidence = $4, person_call_id = $5 where id = $1 and person_id is not distinct from $6`,
          [rev.target_id, before.person_id, before.person_confidence, before.person_evidence, before.person_call_id, after.person_id]);
        await restoreVoices(tx, before, after);
        break;
      case 'retract_speaker': {
        const [session, label] = [rev.target_id.slice(0, rev.target_id.lastIndexOf(':')), rev.target_id.slice(rev.target_id.lastIndexOf(':') + 1)];
        const r = before.row;
        await tx.query(
          `update stream_speakers set entity_id = $3, name = $4, role = $5, method = $6, confidence = $7, evidence = $8, call_id = $9, retracted_at = $10, updated_at = now()
           where session_id = $1 and label = $2 and entity_id is not distinct from $11`,
          [session, label, r.entity_id, r.name, r.role, r.method, r.confidence, r.evidence, r.call_id, r.retracted_at, after.entity_id]);
        const rows: { id: string; person_confidence: number | null; person_evidence: string | null; person_call_id: string | null }[] =
          before.span_rows ?? before.spans.map((s: string) => ({ id: s, person_confidence: r.confidence, person_evidence: r.evidence, person_call_id: null }));
        for (const s of rows) {
          await tx.query(
            `update spans set person_id = $2, person_confidence = $3, person_evidence = $4, person_call_id = $5 where id = $1 and person_id is not distinct from $6`,
            [s.id, r.entity_id, s.person_confidence, s.person_evidence, s.person_call_id, after.entity_id]);
        }
        for (const p of before.voiceprints ?? []) {
          await tx.query(
            `insert into voiceprints (person_id, embedding, session, label, n, created_at) values ($1, $2, $3, $4, $5, $6) on conflict (person_id, session) do nothing`,
            [p.person_id, p.embedding, p.session, p.label, p.n, p.created_at]);
        }
        await restoreVoices(tx, before, after);
        break;
      }
      case 'mark_noise':
        await tx.query('update spans set noise = $2, noise_call_id = $3 where id = $1 and noise = $4', [rev.target_id, before.noise, before.noise_call_id, after.noise]);
        await restoreVoices(tx, {}, after);
        break;
      case 'reextract_claim': {
        const c = (await tx.query('select status from claims where id = $1', [rev.target_id])).rows[0];
        if (c?.status !== 'live') throw new Error(`undo: claim ${rev.target_id} was already re-extracted`);
        await tx.query('update claims set reextract = null where id = $1 and reextract = $2', [rev.target_id, after.reextract]);
        break;
      }
      case 'set_profile':
        if (!before) await tx.query(`delete from entity_profiles where entity_id = $1 and source = 'manual'`, [rev.target_id]);
        else {
          await tx.query(
            `update entity_profiles set source = $2, headline = $3, summary = $4, image_url = $5, url = $6, website = $7, roles = $8, fetched_at = now()
             where entity_id = $1`,
            // Pins recorded before photos moved into Postgres name '/profiles/<file>'; the same bytes now serve from the route.
            [rev.target_id, before.source, before.headline, before.summary, before.image_url?.replace(/^\/profiles\//, '/api/profile-images/') ?? null, before.url, before.website, JSON.stringify(before.roles ?? [])]);
        }
        break;
      case 'retract_topic': {
        const phrases: string[] = Array.isArray(before?.phrases) ? before.phrases : [];
        const edges: string[] = Array.isArray(before?.edges) ? before.edges : [];
        await tx.query(
          `update entities
           set meta = (meta - 'retracted_phrases') || jsonb_build_object('status', $2::text)
           where id = $1`,
          [rev.target_id, typeof before?.status === 'string' ? before.status : 'live']);
        if (phrases.length) {
          await tx.query(
            `insert into entity_aliases (entity_id, alias, mode)
             select $1, alias, 'word_ci' from unnest($2::text[]) as alias
             on conflict (entity_id, alias) do nothing`,
            [rev.target_id, phrases]);
        }
        if (edges.length) {
          await tx.query(
            `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id)
             select src_kind, src_id, rel, dst_kind, dst_id, confidence, meta, call_id from edges where id = any($1::bigint[])
             on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing`,
            [edges]);
        }
        break;
      }
      case 'remove_x_account':
        await tx.query(
          `update x_accounts set status = $2 where handle = $1 and status = $3`,
          [rev.target_id, before.status, after?.status ?? 'removed'],
        );
        break;
      case 'add_x_account':
        if (!before) {
          const row = (
            await tx.query<{ entity_id: string | null }>(
              `select entity_id from x_accounts where handle = $1 for update`,
              [rev.target_id],
            )
          ).rows[0];
          if (row) {
            const hasItems = (
              await tx.query<{ has: boolean }>(
                `select exists(select 1 from items where x_handle = $1) as has`,
                [rev.target_id],
              )
            ).rows[0].has;
            if (row.entity_id === null && !hasItems) {
              await tx.query(`delete from x_accounts where handle = $1`, [rev.target_id]);
            } else {
              await tx.query(`update x_accounts set status = 'removed' where handle = $1`, [rev.target_id]);
            }
          }
        } else {
          await tx.query(
            `update x_accounts
             set status = $2,
                 origin = $3,
                 added_reason = case when $4::boolean then $5 else added_reason end
             where handle = $1`,
            [
              rev.target_id,
              before.status,
              before.origin,
              'added_reason' in before,
              before.added_reason ?? null,
            ],
          );
        }
        break;
      default:
        throw new Error(`undo: no undo for edit ${rev.edit}`);
    }
    await tx.query('update revisions set undone_at = now() where id = $1', [id]);
    return { revisionId: await revise(tx, a, 'undo', rev.target_table, rev.target_id, { revision: id }, null) };
  });
}
