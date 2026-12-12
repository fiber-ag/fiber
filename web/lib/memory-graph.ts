import type pg from "pg";
import { pool } from "./db.ts";

export type GraphKind = "person" | "asset" | "org" | "claim" | "event" | "lesson";
export type GraphNode = { id: string; kind: GraphKind; label: string; detail: string | null; href: string | null };
export type GraphLink = { source: string; target: string; rel: string };
export type MemoryGraph = { nodes: GraphNode[]; links: GraphLink[] };

const ENTITY_KIND: Record<string, GraphKind> = { person: "person", asset: "asset" };
const entityHref = (id: string, type: string) => `/${type === "person" ? "people" : "companies"}/${encodeURIComponent(id)}`;

/**
 * What Fiber remembers, as one graph: live claims first said in the last `days` days (all of them when null), the
 * entities they name or that voice them, the events they refer to, aliases from identity memory, and active lessons
 * from working memory, tied to the entity or episode they cover. Entities, events and lessons appear only when a claim
 * in the window reaches them, so the graph grows with the claim rate, not with everything ever remembered.
 * Node ids are prefixed by kind ("c:12", "e:cg:bitcoin", "v:3", "l:7") so the four id spaces cannot collide.
 */
export async function memoryGraph(db: pg.Pool = pool, days: number | null = 14): Promise<MemoryGraph> {
  const inWindow = `c.status = 'live' and ($1::int is null or c.first_said_at > now() - make_interval(days => $1::int))`;
  const [claims, edges, lessons, lessonClaims] = await Promise.all([
    db.query(`select id::text, statement, stance, stance_entity_id, certainty from claims c where ${inWindow}`, [days]),
    db.query(
      `select e.rel, e.src_kind, e.src_id, e.dst_kind, e.dst_id from edges e
       where e.retracted_at is null and e.rel in ('about', 'voices', 'supports', 'attacks', 'refers_to', 'alias_of')
         and (e.src_kind <> 'claim' or exists (select 1 from claims c where c.id::text = e.src_id and ${inWindow}))
         and (e.dst_kind <> 'claim' or exists (select 1 from claims c where c.id::text = e.dst_id and ${inWindow}))`,
      [days],
    ),
    db.query(`select id::text, agent_id, scope_kind, scope_id, body from memories where status = 'active'`),
    db.query(
      `select distinct m.id::text as lesson_id, e.src_id as claim_id
       from memories m join spans s on s.episode_id::text = m.scope_id
       join edges e on e.rel = 'evidenced_by' and e.dst_kind = 'span' and e.dst_id = s.id::text and e.retracted_at is null
       join claims c on c.id::text = e.src_id and ${inWindow}
       where m.status = 'active' and m.scope_kind = 'episode'`,
      [days],
    ),
  ]);

  const key = (kind: string, id: string) => (kind === "claim" ? `c:${id}` : kind === "event" ? `v:${id}` : `e:${id}`);
  const all = edges.rows.map((r) => ({ source: key(r.src_kind, r.src_id), target: key(r.dst_kind, r.dst_id), rel: r.rel }));
  const claimLinks = all.filter((l) => l.source.startsWith("c:") || l.target.startsWith("c:"));
  const reached = new Set(claimLinks.flatMap((l) => [l.source, l.target]));
  const links: GraphLink[] = [...claimLinks, ...all.filter((l) => l.rel === "alias_of" && reached.has(l.source) && reached.has(l.target))];
  for (const l of lessons.rows) if (l.scope_kind === "entity" && reached.has(`e:${l.scope_id}`)) links.push({ source: `l:${l.id}`, target: `e:${l.scope_id}`, rel: "lesson" });
  for (const r of lessonClaims.rows) links.push({ source: `l:${r.lesson_id}`, target: `c:${r.claim_id}`, rel: "lesson" });

  const used = new Set(links.flatMap((l) => [l.source, l.target]));
  const entityIds = [...used].filter((id) => id.startsWith("e:")).map((id) => id.slice(2));
  const eventIds = [...used].filter((id) => id.startsWith("v:")).map((id) => id.slice(2));
  const [entities, events] = await Promise.all([
    db.query(`select id, type, name from entities where id = any($1)`, [entityIds]),
    db.query(`select id::text, name, occurs_on::text, kind from events where id::text = any($1)`, [eventIds]),
  ]);

  const nodes: GraphNode[] = [
    ...entities.rows.map((e) => ({ id: `e:${e.id}`, kind: ENTITY_KIND[e.type] ?? ("org" as GraphKind), label: e.name, detail: e.type, href: entityHref(e.id, e.type) })),
    ...claims.rows.map((c) => ({ id: `c:${c.id}`, kind: "claim" as GraphKind, label: c.statement, detail: `${c.stance ? `${c.stance} on ${c.stance_entity_id}` : "no stance"} · ${c.certainty}`, href: null })),
    ...events.rows.map((v) => ({ id: `v:${v.id}`, kind: "event" as GraphKind, label: v.name, detail: `${v.kind} · ${v.occurs_on}`, href: null })),
    ...lessons.rows.filter((l) => used.has(`l:${l.id}`)).map((l) => ({ id: `l:${l.id}`, kind: "lesson" as GraphKind, label: l.body, detail: `${l.agent_id} agent lesson`, href: null })),
  ];
  const ids = new Set(nodes.map((n) => n.id));
  return { nodes, links: links.filter((l) => ids.has(l.source) && ids.has(l.target)) };
}
