-- Promos and idents air again and again, word for word; live speech does not. Each run of words heard on a source is
-- counted once per airing, so a turn made of runs aired before is a promo, and a voice that mostly speaks such turns
-- is, for as long as that holds, a promo voice: nothing names it.
create table heard_runs (
  source     text not null,
  hash       bigint not null,
  airings    int not null default 1,
  last_heard timestamptz not null,
  primary key (source, hash)
);

alter table speakers
  add column promo        boolean not null default false,
  add column judged_words int not null default 0,
  add column aired_words  int not null default 0;
