create table entity_avatars (
  entity_id text primary key references entities on delete cascade,
  status text not null check (status in ('found', 'none', 'error')),
  image_url text check (image_url is null or image_url like '/api/profile-images/%'),
  origin_url text,
  provenance text,
  sha256 text,
  mime text,
  width int,
  height int,
  reason text,
  call_id bigint references llm_calls,
  attempts int not null default 1,
  updated_at timestamptz not null default now(),
  check ((status = 'found') = (image_url is not null and sha256 is not null and call_id is not null))
);

create view entity_images as
select e.id as entity_id,
       case when p.source = 'manual' then coalesce(p.image_url, e.meta->>'image')
            else coalesce(a.image_url, p.image_url, e.meta->>'image') end as image_url,
       case when p.source = 'manual' then 'manual'
            when a.image_url is not null then 'agent'
            when p.image_url is not null then p.source
            when e.meta->>'image' is not null then 'metadata'
            else null end as image_source
from entities e
left join entity_profiles p on p.entity_id = e.id
left join entity_avatars a on a.entity_id = e.id and a.status = 'found';
