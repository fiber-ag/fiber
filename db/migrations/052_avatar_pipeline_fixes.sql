alter table x_authors add column if not exists avatar_url text;

-- Allow deterministic zero-LLM fast-path avatar commits (call_id is null) while keeping image_url + sha256 required for 'found'.
alter table entity_avatars drop constraint if exists entity_avatars_check;
alter table entity_avatars add constraint entity_avatars_check
  check ((status = 'found') = (image_url is not null and sha256 is not null));

-- Clear poisoned or stale non-found avatar rows so they re-run under the fixed pipeline:
-- 1. Historical tool-unavailable failures and transient HTTP/network errors locked into the 30-day 'none' cooldown.
-- 2. Entities that now carry a grounded X handle or Wikidata QID.
-- 3. Organisations whose wide wordmark logos were rejected by the old 64px-minimum / 4:1 aspect gate.
delete from entity_avatars a
 using entities e
 where e.id = a.entity_id
   and a.status <> 'found'
   and (
     a.reason ilike '%No such tool%'
     or a.reason ilike '%not available in this session%'
     or a.reason ilike '%HTTP 4%'
     or a.reason ilike '%HTTP 5%'
     or a.reason ilike '%429%'
     or a.reason ilike '%timeout%'
     or a.reason ilike '%rate limit%'
     or e.meta->>'x_handle' is not null
     or e.meta->>'wikidata' is not null
     or (e.type = 'org' and (a.reason ilike '%smaller than 64px%' or a.reason ilike '%aspect ratio%'))
   );
