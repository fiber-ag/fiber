/**
 * What one reader follows, kept in their own browser as a cookie so server pages can read it: person entity ids, tracked
 * topic entity ids, followed story ids and saved claim ids. Nothing here is ever written to the database.
 */
export type Prefs = { people: string[]; topics: string[]; stories: string[]; saved: string[] };
export type PrefKey = keyof Prefs;

export const PREFS_COOKIE = "fiber_prefs";
export const EMPTY_PREFS: Prefs = { people: [], topics: [], stories: [], saved: [] };
const MAX = 150;
const ENTITY_ID = /^[\w:.\-]{1,120}$/;
/** Each list's ids: entities and claims as before; a story id is the story's number. */
const VALID: Record<PrefKey, RegExp> = { people: ENTITY_ID, topics: ENTITY_ID, stories: /^\d{1,18}$/, saved: ENTITY_ID };
const KEYS = Object.keys(VALID) as PrefKey[];

/** Parses the cookie value; anything malformed reads as nothing followed, and a cookie from before a list existed reads it as empty. */
export function parsePrefs(raw: string | null | undefined): Prefs {
  if (!raw) return EMPTY_PREFS;
  let data: unknown;
  try {
    data = JSON.parse(decodeURIComponent(raw));
  } catch {
    return EMPTY_PREFS;
  }
  const out: Prefs = { people: [], topics: [], stories: [], saved: [] };
  for (const k of KEYS) {
    const list = (data as Record<string, unknown> | null)?.[k];
    if (Array.isArray(list)) out[k] = [...new Set(list.filter((v): v is string => typeof v === "string" && VALID[k].test(v)))].slice(0, MAX);
  }
  return out;
}

export const serializePrefs = (p: Prefs) => encodeURIComponent(JSON.stringify(p));

/**
 * Adds `id` to the front of the list, or removes it when present. `also` names older ids of the same thing (a merged
 * story's, which now opens its survivor): any of them counts as present, and removing takes them all.
 */
export function togglePref(p: Prefs, key: PrefKey, id: string, also: string[] = []): Prefs {
  const list = p[key];
  const same = new Set([id, ...also]);
  if (list.some((x) => same.has(x))) return { ...p, [key]: list.filter((x) => !same.has(x)) };
  const next = { ...p, [key]: [id, ...list] };
  if (list.length >= MAX || serializePrefs(next).length > 4000) return p;
  return next;
}
