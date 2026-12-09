import type pg from 'pg';

export const RELS = ['voices', 'supports', 'attacks', 'about', 'refers_to', 'evidenced_by', 'same_as', 're_report_of', 'alias_of', 'in_story'] as const;
export type Rel = (typeof RELS)[number];

export type EdgeInput = {
  src_kind: string; src_id: string; rel: Rel; dst_kind: string; dst_id: string;
  meta?: object; call_id?: string | null; confidence?: number | null;
};

// Re-filing the same edge is a no-op, so a retried episode never doubles the graph. Returns the new edge's id, or null.
export async function addEdge(tx: pg.PoolClient, e: EdgeInput): Promise<string | null> {
  const r = await tx.query(
    `insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta, call_id, confidence)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (src_kind, src_id, rel, dst_kind, dst_id) where retracted_at is null do nothing returning id`,
    [e.src_kind, e.src_id, e.rel, e.dst_kind, e.dst_id, JSON.stringify(e.meta ?? {}), e.call_id ?? null, e.confidence ?? null],
  );
  return r.rows[0] ? String(r.rows[0].id) : null;
}
