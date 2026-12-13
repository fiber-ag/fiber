-- A caption or thumbnail card says who spoke; a Wikipedia name search or the avatar agent only guesses.
-- A card profile's photo is shown before an agent's, and every card speaker is copied again, so a profile a name search
-- made over a card (its namesake's description, portrait and roles) is cleared back to the card.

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

update stream_speakers set carded_at = null where method in ('caption', 'thumbnail');
