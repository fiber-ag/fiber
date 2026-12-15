import type { Db } from './db/pool.ts';

/** Runs in-process on CPU: no API key, and no claim text leaves the machine. Changing it re-embeds every claim. */
export const EMBED_MODEL = 'Xenova/all-MiniLM-L6-v2';
const BATCH = 64;

type Extractor = (texts: string[], opts: { pooling: 'mean'; normalize: true }) => Promise<{ data: Float32Array; dims: number[] }>;
let extractor: Promise<Extractor> | undefined;

/** Unit-length vectors, one per text. The model (about 25 MB) downloads on first use and is cached on disk. */
export async function embed(texts: string[]): Promise<Float32Array[]> {
  extractor ??= import('@huggingface/transformers').then((t) => t.pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' }) as unknown as Extractor);
  const out = await (await extractor)(texts, { pooling: 'mean', normalize: true });
  const dim = out.dims[1];
  return texts.map((_, i) => out.data.slice(i * dim, (i + 1) * dim));
}

/** Embeds live claims that have no vector from the current model; safe to re-run. Returns how many it wrote. */
export async function embedMissing(db: Db, limit: number | null = null): Promise<number> {
  let done = 0;
  while (limit === null || done < limit) {
    const { rows } = await db.query<{ id: string; statement: string }>(
      `select c.id::text, c.statement from claims c
       where c.status = 'live' and not exists (select 1 from claim_embeddings e where e.claim_id = c.id and e.model = $1)
       order by c.id desc limit $2`,
      [EMBED_MODEL, Math.min(BATCH, limit === null ? BATCH : limit - done)],
    );
    if (!rows.length) break;
    const vecs = await embed(rows.map((r) => r.statement));
    await db.query(
      `insert into claim_embeddings (claim_id, model, vec)
       select * from unnest($1::bigint[], $2::text[], $3::bytea[])
       on conflict (claim_id) do update set model = excluded.model, vec = excluded.vec`,
      [rows.map((r) => r.id), rows.map(() => EMBED_MODEL), vecs.map((v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength))],
    );
    done += rows.length;
  }
  return done;
}
