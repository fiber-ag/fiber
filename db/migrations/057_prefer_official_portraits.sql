-- Refresh people whose saved avatar came from X even though they have a Wikidata QID or a non-X Wikipedia portrait,
-- so the avatar pipeline picks their real official portrait first and uses X only as a backup.
delete from entity_avatars a
 using entities e
 where e.id = a.entity_id
   and e.type = 'person'
   and a.status = 'found'
   and a.provenance like '%"kind":"x"%'
   and (
     e.meta->>'wikidata' is not null
     or exists (
       select 1 from entity_profiles p
        where p.entity_id = e.id
          and p.source = 'wikipedia'
          and p.image_url is not null
          and p.image_url not like 'https://unavatar.io/%'
     )
   );
