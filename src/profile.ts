import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';
import { transaction, type Db } from './db/pool.ts';
import { revise, type Actor } from './identity.ts';

const MAX_BYTES = 5 * 1024 * 1024;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAGIC: [ImageMime, number[]][] = [['image/jpeg', [0xff, 0xd8, 0xff]], ['image/png', [0x89, 0x50, 0x4e, 0x47]], ['image/gif', [0x47, 0x49, 0x46]]];

/** The image type from its first bytes, so a page of HTML saved under a photo's name is refused. */
export function sniffImage(bytes: Uint8Array): ImageMime | null {
  for (const [type, sig] of MAGIC) if (sig.every((b, i) => bytes[i] === b)) return type;
  const head = new TextDecoder().decode(bytes.subarray(0, 12));
  return head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' ? 'image/webp' : null;
}

/** A file name from the entity id and the photo's hash, so a new photo gets a new URL and no cache serves the old one. */
export const photoName = (entityId: string, bytes: Uint8Array, type: string) =>
  `${entityId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.${EXT[type]}`;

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
 * Pins a person's or organisation's profile by hand: the photo is downloaded once and stored in the database, and the
 * profile is marked 'manual' so enrichment never overwrites it. Fields left out keep their current values. The edit is
 * a 'set_profile' revision that `fiber undo` reverses.
 */
export async function setProfile(db: Db, entityId: string, pin: ProfilePin, a: Actor) {
  if (!Object.values(pin).some(Boolean)) throw new Error('profile set: give at least one of --image, --headline, --url, --summary');
  const entity = (await db.query('select id from entities where id = $1', [entityId])).rows[0];
  if (!entity) throw new Error(`profile set: no entity ${entityId}`);
  let photo: ImageBytes | undefined;
  if (pin.image) {
    const bytes = await loadPhoto(pin.image);
    const type = sniffImage(bytes);
    if (!type) throw new Error('photo: not a JPEG, PNG, WebP or GIF (a login page or an expired link?)');
    photo = { bytes, mime: type, ...(imageInfo(bytes, type) ?? { width: 0, height: 0 }), sha256: createHash('sha256').update(bytes).digest('hex'), origin: pin.image };
  }
  return transaction(db, async (tx) => {
    await tx.query('select id from entities where id = $1 for update', [entityId]);
    const image_url = photo && await savePhoto(tx, entityId, photo);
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

export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
export type ImageBytes = { readonly bytes: Uint8Array; readonly mime: ImageMime; readonly width: number; readonly height: number; readonly sha256: string; readonly origin: string | null };
export type FetchImageError = string;
export type DnsLookup = (hostname: string, options: { all: true }) => Promise<readonly { address: string; family: number }[]>;
type FetchOptions = { fetch?: typeof fetch; lookup?: DnsLookup; timeoutMs?: number; maxBytes?: number };

export function imageInfo(bytes: Uint8Array, mime: ImageMime): { width: number; height: number } | null {
  const b = Buffer.from(bytes);
  let width = 0, height = 0;
  if (mime === 'image/png') {
    if (b.length < 45 || !b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || b.toString('ascii', 12, 16) !== 'IHDR' || b.readUInt32BE(8) !== 13 || b.toString('ascii', b.length - 8, b.length - 4) !== 'IEND' || b.readUInt32BE(b.length - 12) !== 0) return null;
    width = b.readUInt32BE(16); height = b.readUInt32BE(20);
  } else if (mime === 'image/gif') {
    if (b.length < 14 || !/^GIF8[79]a$/.test(b.toString('ascii', 0, 6)) || b.at(-1) !== 0x3b) return null;
    width = b.readUInt16LE(6); height = b.readUInt16LE(8);
  } else if (mime === 'image/jpeg') {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b.at(-2) !== 0xff || b.at(-1) !== 0xd9) return null;
    for (let i = 2; i + 3 < b.length;) {
      if (b[i++] !== 0xff) return null;
      while (b[i] === 0xff) i++;
      const marker = b[i++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 2 > b.length) return null;
      const length = b.readUInt16BE(i);
      if (length < 2 || i + length > b.length) return null;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (length < 8) return null;
        height = b.readUInt16BE(i + 3); width = b.readUInt16BE(i + 5); break;
      }
      i += length;
    }
  } else {
    if (b.length < 20 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP' || b.readUInt32LE(4) + 8 !== b.length) return null;
    const kind = b.toString('ascii', 12, 16);
    const size = b.readUInt32LE(16);
    if (size + 20 > b.length) return null;
    if (kind === 'VP8X' && size >= 10) {
      width = b.readUIntLE(24, 3) + 1; height = b.readUIntLE(27, 3) + 1;
    } else if (kind === 'VP8L' && size >= 5 && b[20] === 0x2f) {
      const bits = b.readUInt32LE(21);
      width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (kind === 'VP8 ' && size >= 10 && b[23] === 0x9d && b[24] === 1 && b[25] === 0x2a) {
      width = b.readUInt16LE(26) & 0x3fff; height = b.readUInt16LE(28) & 0x3fff;
    }
  }
  return width > 0 && height > 0 ? { width, height } : null;
}

export function isPrivateIp(ip: string): boolean {
  const host = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (host.includes(':')) {
    if (!isIP(host)) return true;
    const expanded = new URL(`http://[${host}]`).hostname.slice(1, -1);
    if (expanded.startsWith('::ffff:')) {
      const tail = expanded.slice(7).split(':');
      const n = parseInt(tail[0], 16) * 65536 + parseInt(tail[1], 16);
      return isPrivateIp([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
    }
    return expanded === '::' || expanded === '::1' || /^(f[cd]|fe[89ab]|ff)/.test(expanded) || expanded.startsWith('::');
  }
  if (isIP(host) !== 4) return true;
  const [a, b] = host.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

async function checkedUrl(raw: string, opts: FetchOptions, signal: AbortSignal) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HTTPS without credentials required');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivateIp(host)) throw new Error('private IP refused');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('private host refused');
  const lookup: DnsLookup = opts.lookup ?? ((hostname, options) => dnsLookup(hostname, options));
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const addresses = await Promise.race([
    isIP(host) ? Promise.resolve([{ address: host, family: isIP(host) }]) : (!opts.fetch || opts.lookup) ? lookup(host, { all: true }) : Promise.resolve([]),
    new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    }),
  ]).finally(() => signal.removeEventListener('abort', abort));
  if ((!opts.fetch && !addresses.length) || addresses.some((a) => isPrivateIp(a.address))) throw new Error('private or unresolved host refused');
  return { url, addresses };
}

async function requestBytes(raw: string, opts: FetchOptions, html: boolean): Promise<{ bytes: Uint8Array; finalUrl: string }> {
  const maxBytes = opts.maxBytes ?? (html ? 512 * 1024 : MAX_BYTES);
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 20_000);
  for (let hop = 0; hop <= 3; hop++) {
    const { url, addresses } = await checkedUrl(raw, opts, signal);
    let status: number, location: string | null, contentType: string;
    let body: AsyncIterable<Uint8Array>;
    let cancel: () => void;
    if (opts.fetch) {
      const response = await opts.fetch(url.href, { redirect: 'manual', signal });
      status = response.status; location = response.headers.get('location'); contentType = response.headers.get('content-type') ?? '';
      body = (async function* () {
        const reader = response.body?.getReader();
        if (!reader) return;
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            yield chunk.value;
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      })();
      cancel = () => { void response.body?.cancel().catch(() => {}); };
    } else {
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        const req = httpsRequest(url, {
          signal, headers: { 'user-agent': 'fiber-research/0.1 (profile images)' },
          // Pin the DNS answer that passed validation, including when the resolver requests all addresses.
          lookup: (_host, options, callback) => {
            const selected = addresses.find((a) => !options.family || a.family === options.family) ?? addresses[0];
            if (options.all) callback(null, [selected]);
            else callback(null, selected.address, selected.family);
          },
        }, resolve);
        req.on('error', reject); req.end();
      });
      status = response.statusCode ?? 0; location = response.headers.location ?? null; contentType = response.headers['content-type'] ?? '';
      body = response; cancel = () => response.destroy();
    }
    if ([301, 302, 303, 307, 308].includes(status)) {
      cancel();
      if (!location || hop === 3) throw new Error('redirect limit or missing location');
      raw = new URL(location, url).href; continue;
    }
    if (status < 200 || status >= 300) { cancel(); throw new Error(`HTTP ${status}`); }
    if (html && !['text/html', 'application/xhtml+xml'].includes(contentType.split(';')[0].trim().toLowerCase())) { cancel(); throw new Error('not HTML'); }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of body) {
        size += chunk.length;
        if (size > maxBytes) throw new Error('byte limit exceeded');
        chunks.push(chunk);
      }
    } catch (err) { cancel(); throw err; }
    return { bytes: Buffer.concat(chunks), finalUrl: url.href };
  }
  throw new Error('redirect limit');
}

export async function fetchImage(url: string, opts: FetchOptions = {}): Promise<{ ok: true; image: ImageBytes } | { ok: false; error: FetchImageError }> {
  try {
    const { bytes, finalUrl } = await requestBytes(url, opts, false);
    const mime = sniffImage(bytes);
    const info = mime && imageInfo(bytes, mime);
    if (!mime || !info) throw new Error('not a complete JPEG, PNG, WebP or GIF');
    return { ok: true, image: { bytes, mime, ...info, sha256: createHash('sha256').update(bytes).digest('hex'), origin: finalUrl } };
  } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
}

export async function fetchPage(url: string, opts: FetchOptions = {}): Promise<{ ok: true; finalUrl: string; html: string } | { ok: false; error: FetchImageError }> {
  try {
    const { bytes, finalUrl } = await requestBytes(url, opts, true);
    return { ok: true, finalUrl, html: new TextDecoder().decode(bytes) };
  } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
}

/**
 * Copies photo files written before photos lived in the database (web/public/profiles/) into `photos`, and repoints
 * any '/profiles/<name>' URL at '/api/profile-images/<name>'. Safe to rerun: existing names are left alone.
 */
export async function importPhotos(db: Db, dir: URL): Promise<{ imported: number; rewritten: number }> {
  let files: string[];
  try { files = await readdir(dir); }
  catch (err) { if (err instanceof Error && 'code' in err && err.code === 'ENOENT') files = []; else throw err; }
  let imported = 0;
  for (const name of files) {
    if (!/^[a-z0-9-]+-[a-f0-9]{8}\.(jpg|png|webp|gif)$/.test(name)) continue;
    const bytes = await readFile(new URL(name, dir));
    const mime = sniffImage(bytes);
    if (!mime) continue;
    imported += (await db.query('insert into photos (name, mime, bytes) values ($1, $2, $3) on conflict (name) do nothing', [name, mime, bytes])).rowCount ?? 0;
  }
  const rewritten = ((await db.query(`update entity_profiles set image_url = '/api/profile-images/' || substr(image_url, 11) where image_url like '/profiles/%'`)).rowCount ?? 0)
    + ((await db.query(`update entities set meta = jsonb_set(meta, '{image}', to_jsonb('/api/profile-images/' || substr(meta->>'image', 11))) where meta->>'image' like '/profiles/%'`)).rowCount ?? 0);
  return { imported, rewritten };
}

/** Stores a photo's bytes under its content-addressed name and returns the URL the web app serves it at. */
export async function savePhoto(db: Pick<pg.ClientBase, 'query'>, entityId: string, image: ImageBytes): Promise<string> {
  const name = photoName(entityId, image.bytes, image.mime);
  await db.query('insert into photos (name, mime, bytes) values ($1, $2, $3) on conflict (name) do nothing', [name, image.mime, image.bytes]);
  return `/api/profile-images/${name}`;
}
