-- A profile comes from what the sources said (a caption or thumbnail card, the broadcast) or from a Wikidata item pinned
-- by hand in registry/entities.json; never from a search by name, which finds namesakes (a card speaker showed a
-- namesake's portrait and description).

-- A card profile's photo is the publisher's own, shown before one the avatar agent found.
create or replace view entity_images as
select e.id as entity_id,
       case when p.source = 'manual' then coalesce(p.image_url, e.meta->>'image')
            when p.source = 'card' and p.image_url is not null then p.image_url
            else coalesce(a.image_url, p.image_url, e.meta->>'image') end as image_url,
       case when p.source = 'manual' then 'manual'
            when p.source = 'card' and p.image_url is not null then 'card'
            when a.image_url is not null then 'agent'
            when p.image_url is not null then p.source
            when e.meta->>'image' is not null then 'metadata'
            else null end as image_source
from entities e
left join entity_profiles p on p.entity_id = e.id
left join entity_avatars a on a.entity_id = e.id and a.status = 'found';

-- Every Wikipedia profile of an entity with no pinned item came from a name search: it goes, and enrichment builds the
-- profile again from the sources. The avatar agent read that profile as who the entity is, so its pick goes too.
delete from entity_avatars a using entity_profiles p, entities e
 where p.entity_id = a.entity_id and e.id = a.entity_id and p.source = 'wikipedia' and e.meta->>'wikidata' is null;
delete from entity_profiles p using entities e
 where e.id = p.entity_id and p.source = 'wikipedia' and e.meta->>'wikidata' is null;

-- Every caption and thumbnail card is copied onto its person again.
update stream_speakers set carded_at = null where method in ('caption', 'thumbnail');
