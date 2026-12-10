-- Price moves exist only for live claims. Every path that retracts or merges a claim (re-extraction, resolve, manual
-- merge) drops its moves here; a claim that comes back live (an undone merge) gets fresh moves from the moves job.
create function drop_moves_of_dead_claim() returns trigger language plpgsql as $$
begin
  delete from claim_moves where claim_id = new.id;
  return new;
end $$;

create trigger claims_drop_moves after update of status on claims
  for each row when (new.status <> 'live' and old.status = 'live') execute function drop_moves_of_dead_claim();

delete from claim_moves m using claims c where c.id = m.claim_id and c.status <> 'live';
