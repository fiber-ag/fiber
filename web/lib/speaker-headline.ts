export const SPEAKER_HEADLINE = `case when en.type = 'person' then coalesce(
  case when p.source = 'manual' then nullif(trim(p.headline), '') end,
  nullif(concat_ws(', ', nullif(trim(p.roles->0->>'title'), ''), nullif(trim(p.roles->0->>'org'), '')), ''),
  nullif(trim(en.meta->>'role'), ''),
  case when p.source in ('card', 'stream') then nullif(trim(p.headline), '') end,
  (select trim(ev.meta->>'speaker_role')
   from edges v
   join claims c on c.id = v.dst_id::bigint and c.status = 'live'
   join edges ev on ev.src_kind = 'claim' and ev.src_id = v.dst_id and ev.rel = 'evidenced_by'
     and ev.dst_kind = 'span' and ev.retracted_at is null
   join spans sp on sp.id = ev.dst_id::bigint
   where v.src_kind = 'entity' and v.src_id = en.id and v.rel = 'voices'
     and v.dst_kind = 'claim' and v.retracted_at is null
     and ev.meta->>'speaker_id' = en.id and nullif(trim(ev.meta->>'speaker_role'), '') is not null
   order by sp.said_at desc, ev.id desc limit 1),
  nullif(trim(p.headline), '')
) else p.headline end`;
