-- A stance names the instrument it leans on, and only a tradable one (a coin, or an org with a US ticker) can carry it.
alter table claims alter column stance drop not null;
alter table claims add column stance_entity_id text references entities(id);

update entities e set meta = e.meta || jsonb_build_object('us_ticker', t.ticker)
from (values
  ('o:blackrock', 'BLK'),
  ('o:strategy', 'MSTR'),
  ('o:coinbase', 'COIN'),
  ('o:circle', 'CRCL'),
  ('o:robinhood', 'HOOD'),
  ('o:cme-group', 'CME'),
  ('o:jpmorgan', 'JPM'),
  ('o:trump-media', 'DJT'),
  ('o:bitmine', 'BMNR')
) as t(id, ticker)
where e.id = t.id;

update entities set meta = meta || jsonb_build_object('us_ticker', left(meta->>'ticker', -3))
where type = 'org' and meta->>'ticker' like '%.US';

-- Old claims leaned on their first about entity; that lean survives only when the entity is tradable.
with first_about as (
  select distinct on (e.src_id) e.src_id::bigint as claim_id, e.dst_id
  from edges e
  where e.rel = 'about' and e.src_kind = 'claim' and e.dst_kind = 'entity' and e.retracted_at is null
  order by e.src_id, e.id
)
update claims c set stance_entity_id = f.dst_id
from first_about f
join entities e on e.id = f.dst_id
where c.id = f.claim_id
  and (e.type = 'asset' or (e.type = 'org' and nullif(e.meta->>'us_ticker', '') is not null));

update claims set stance = null where stance_entity_id is null;

alter table claims add constraint claims_stance_pair
  check ((stance is null) = (stance_entity_id is null));
