import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { transaction, type Db } from './db/pool.ts';
import { revise, type Actor } from './identity.ts';

/** Where pinned photos live: served by the web app at /profiles/<file>, and committed so a deploy carries them. */
export const PHOTO_DIR = new URL('../web/public/profiles/', import.meta.url);
const MAX_BYTES = 5 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAGIC: [string, number[]][] = [['image/jpeg', [0xff, 0xd8, 0xff]], ['image/png', [0x89, 0x50, 0x4e, 0x47]], ['image/gif', [0x47, 0x49, 0x46]]];

/** The image type from its first bytes, so a page of HTML saved under a photo's name is refused. */
export function sniffImage(bytes: Uint8Array): string | null {
  for (const [type, sig] of MAGIC) if (sig.every((b, i) => bytes[i] === b)) return type;
  const head = new TextDecoder().decode(bytes.subarray(0, 12));
  return head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' ? 'image/webp' : null;
}

/** A file name from the entity id and the photo's hash, so a new photo gets a new URL and no cache serves the old one. */
export const photoName = (entityId: string, bytes: Uint8Array, type: string) =>
  `${entityId.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')}-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.${EXT[type]}`;

async function loadPhoto(src: string): Promise<Uint8Array> {
  if (/^https?:\/\//i.test(src)) {
    const res = await fetch(src, { headers: { 'user-agent': 'Mozilla/5.0 (fiber profile pin)' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`photo: HTTP ${res.status} from ${new URL(src).host}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_BYTES) throw new Error('photo: larger than 5 MB');
    return bytes;
  }
  return new Uint8Array(await readFile(src));
}

export type ProfilePin = { image?: string; headline?: string; url?: string; summary?: string };

/**
 * Pins a person's or organisation's profile by hand: the photo is downloaded once and stored with the app, and the
 * profile is marked 'manual' so enrichment never overwrites it. Fields left out keep their current values. The edit is
 * a 'set_profile' revision that `fiber undo` reverses.
 */
export async function setProfile(db: Db, entityId: string, pin: ProfilePin, a: Actor, dir: URL = PHOTO_DIR) {
  if (!Object.values(pin).some(Boolean)) throw new Error('profile set: give at least one of --image, --headline, --url, --summary');
  const entity = (await db.query('select id from entities where id = $1', [entityId])).rows[0];
  if (!entity) throw new Error(`profile set: no entity ${entityId}`);
  let image_url: string | undefined;
  if (pin.image) {
    const bytes = await loadPhoto(pin.image);
    const type = sniffImage(bytes);
    if (!type) throw new Error('photo: not a JPEG, PNG, WebP or GIF (a login page or an expired link?)');
    const file = photoName(entityId, bytes, type);
    await mkdir(dir, { recursive: true });
    await writeFile(new URL(file, dir), bytes);
    image_url = `/profiles/${file}`;
  }
  return transaction(db, async (tx) => {
    const before = (await tx.query('select * from entity_profiles where entity_id = $1 for update', [entityId])).rows[0] ?? null;
    const after = {
      source: 'manual',
      headline: pin.headline ?? before?.headline ?? null,
      summary: pin.summary ?? before?.summary ?? null,
      image_url: image_url ?? before?.image_url ?? null,
      url: pin.url ?? before?.url ?? null,
      website: before?.website ?? null,
      // A typed headline replaces the roles a model read from an older source, which would otherwise show first.
      roles: pin.headline ? [] : (before?.roles ?? []),
    };
    await tx.query(
      `insert into entity_profiles (entity_id, source, headline, summary, image_url, url, website, roles)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (entity_id) do update set source = excluded.source, headline = excluded.headline, summary = excluded.summary,
         image_url = excluded.image_url, url = excluded.url, website = excluded.website, roles = excluded.roles, fetched_at = now()`,
      [entityId, after.source, after.headline, after.summary, after.image_url, after.url, after.website, JSON.stringify(after.roles)],
    );
    const revisionId = await revise(tx, a, 'set_profile', 'entity_profiles', entityId, before, after);
    return { revisionId, profile: after };
  });
}
