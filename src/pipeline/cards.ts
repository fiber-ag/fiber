import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Db } from '../db/pool.ts';
import { savePhoto } from '../profile.ts';
import { stripTitles } from '../speakers.ts';

// Code only. A speaker the box named from a caption or a video's thumbnail was named by what the publisher printed:
// the name, the role under it and, on a thumbnail, the person's photo. Once the speaker is linked to a person, that card
// is copied onto the person: the role becomes the profile's headline unless a person set one or the person is pinned to
// a Wikidata item, the thumbnail photo becomes the person's picture when they have none, and the card is cropped as the
// proof of the name. A profile a Wikipedia name search found is cleared first: the card says who spoke, a search by name
// only guesses, and its namesake's description and portrait are noise beside it.

export type ImageBox = { x0: number; y0: number; x1: number; y1: number };
type CardPerson = { name: string; role: string | null; photo: ImageBox | null; card: ImageBox | null };

// Around the face, so the crop is a head and shoulders; a card is cropped nearly as drawn.
const PHOTO_PAD = 0.08;
const CARD_PAD = 0.03;
const PHOTO_MAX = 400;
const CARD_MAX = 640;
// A crop smaller than this many pixels a side is a misread box, not a photo.
const MIN_SIDE = 24;
const BATCH = 200;

/** The part of a picture a box covers, padded by a share of its size and kept on the picture, as JPEG; null when too small. */
export async function cropBox(image: Buffer, box: ImageBox, pad: number, maxSide: number): Promise<{ bytes: Buffer; width: number; height: number } | null> {
  const { width: W, height: H } = await sharp(image).metadata();
  if (!W || !H) return null;
  const w = box.x1 - box.x0;
  const h = box.y1 - box.y0;
  const left = Math.max(0, Math.floor((box.x0 - w * pad) * W));
  const top = Math.max(0, Math.floor((box.y0 - h * pad) * H));
  const right = Math.min(W, Math.ceil((box.x1 + w * pad) * W));
  const bottom = Math.min(H, Math.ceil((box.y1 + h * pad) * H));
  if (right - left < MIN_SIDE || bottom - top < MIN_SIDE) return null;
  const { data, info } = await sharp(image)
    .extract({ left, top, width: right - left, height: bottom - top })
    .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer({ resolveWithObject: true });
  return { bytes: data, width: info.width, height: info.height };
}

const key = (name: string) => stripTitles(name).toLowerCase().replace(/\s+/g, ' ').trim();

/** The thumbnail person a speaker's name is, or null. */
export function cardFor(name: string, people: CardPerson[] | null): CardPerson | null {
  const found = (people ?? []).filter((p) => key(p.name) === key(name));
  return found.length === 1 ? found[0] : null;
}

/** A profile a Wikipedia name search made for this person, emptied into a 'card' one; a pinned Wikidata item stays. */
async function clearSearched(db: Db, entityId: string): Promise<void> {
  await db.query(
    `update entity_profiles p set source = 'card', headline = null, summary = null, image_url = null, url = null, website = null,
       roles = '[]', fetched_at = now()
     from entities e where e.id = p.entity_id and p.entity_id = $1 and p.source = 'wikipedia' and e.meta->>'wikidata' is null`,
    [entityId]);
}

/** The card's role as the person's headline: a new 'card' profile, or over one built from a broadcast or a miss. */
async function cardRole(db: Db, entityId: string, role: string): Promise<boolean> {
  const r = await db.query(
    `insert into entity_profiles (entity_id, source, headline) values ($1, 'card', $2)
     on conflict (entity_id) do update set headline = excluded.headline, roles = '[]',
       source = case when entity_profiles.source = 'none' then 'card' else entity_profiles.source end, fetched_at = now()
     where entity_profiles.source in ('card', 'stream', 'none') and entity_profiles.headline is distinct from excluded.headline`,
    [entityId, role]);
  return (r.rowCount ?? 0) > 0;
}

/** The thumbnail photo as the person's picture, unless their profile or registry entry has one; an agent's guess gives way. */
async function cardPhoto(db: Db, entityId: string, thumbnail: Buffer, box: ImageBox): Promise<boolean> {
  const has = (await db.query(
    `select coalesce(p.image_url, e.meta->>'image') as image_url, p.source from entities e
     left join entity_profiles p on p.entity_id = e.id where e.id = $1`, [entityId])).rows[0];
  if (has?.image_url || has?.source === 'manual') return false;
  const crop = await cropBox(thumbnail, box, PHOTO_PAD, PHOTO_MAX);
  if (!crop) return false;
  const url = await savePhoto(db, entityId, {
    bytes: crop.bytes, mime: 'image/jpeg', width: crop.width, height: crop.height,
    sha256: createHash('sha256').update(crop.bytes).digest('hex'), origin: 'video thumbnail',
  });
  const r = await db.query(
    `insert into entity_profiles (entity_id, source, image_url) values ($1, 'card', $2)
     on conflict (entity_id) do update set image_url = excluded.image_url
     where entity_profiles.image_url is null and entity_profiles.source <> 'manual'`,
    [entityId, url]);
  return (r.rowCount ?? 0) > 0;
}

/** The card cropped off the thumbnail as the proof of the name, as a caption crop is; never over one already stored. */
async function cardCrop(db: Db, sessionId: string, label: string, thumbnail: Buffer, box: ImageBox): Promise<boolean> {
  if ((await db.query('select 1 from speaker_captions where session_id = $1 and label = $2', [sessionId, label])).rowCount) return false;
  const crop = await cropBox(thumbnail, box, CARD_PAD, CARD_MAX);
  if (!crop) return false;
  const r = await db.query(
    `insert into speaker_captions (session_id, label, frame_id, image) values ($1, $2, 1, $3) on conflict (session_id, label) do nothing`,
    [sessionId, label, crop.bytes]);
  return (r.rowCount ?? 0) > 0;
}

/** Copies the card of every linked caption or thumbnail speaker whose name changed since its last copy onto its person. */
export async function adoptCards(db: Db): Promise<{ speakers: number; roles: number; photos: number; crops: number }> {
  const rows = (await db.query(
    `select ss.session_id, ss.label, ss.name, ss.role, ss.method, ss.entity_id, t.image as thumbnail, t.people
     from stream_speakers ss left join video_thumbnails t on t.session_id = ss.session_id and ss.method = 'thumbnail'
     where ss.entity_id is not null and ss.retracted_at is null and not ss.promo and ss.merged_into is null
       and ss.method in ('caption', 'thumbnail') and (ss.carded_at is null or ss.carded_at < ss.updated_at)
     order by ss.updated_at limit $1`, [BATCH])).rows;
  const sum = { speakers: rows.length, roles: 0, photos: 0, crops: 0 };
  for (const r of rows) {
    try {
      const person = r.method === 'thumbnail' ? cardFor(r.name, r.people) : null;
      await clearSearched(db, r.entity_id);
      const role = r.role ?? person?.role ?? null;
      if (role && await cardRole(db, r.entity_id, role)) sum.roles++;
      if (person && r.thumbnail) {
        if (person.photo && await cardPhoto(db, r.entity_id, r.thumbnail, person.photo)) sum.photos++;
        const card = person.card ?? person.photo;
        if (card && await cardCrop(db, r.session_id, r.label, r.thumbnail, card)) sum.crops++;
      }
    } catch (err) {
      // A picture that will not decode loses its photo and crop, not the role or the other speakers.
      console.error(`cards ${r.session_id}/${r.label}: ${(err as Error).message}`);
    }
    await db.query('update stream_speakers set carded_at = now() where session_id = $1 and label = $2', [r.session_id, r.label]);
  }
  return sum;
}
