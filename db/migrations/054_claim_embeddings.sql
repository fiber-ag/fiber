-- One sentence embedding per claim, for "who said something like this before" on the Memory page.
-- vec is a unit-length float32 array stored raw (4 bytes per dimension), so cosine similarity is a dot product.
-- Compared in the web process: pgvector is not installed on prod, and a topic holds a few thousand claims at most.
create table claim_embeddings (
  claim_id bigint primary key references claims(id) on delete cascade,
  model text not null,
  vec bytea not null
);
