/**
 * What one reader follows, kept in their own browser as a cookie so server pages can read it: person entity ids, tracked
 * topic entity ids and saved claim ids. Nothing here is ever written to the database.
 */
export type Prefs = { people: string[]; topics: string[]; saved: string[] };
export type PrefKey = keyof Prefs;

export const PREFS_COOKIE = "fiber_prefs";
export const EMPTY_PREFS: Prefs = { people: [], topics: [], saved: [] };
const KEYS: PrefKey[] = ["people", "topics", "saved"];
const MAX = 150;
const ID = /^[\w:.\-]{1,120}$/;

/** Parses the cookie value; anything malformed reads as nothing followed. */
export function parsePrefs(raw: string | null | undefined): Prefs {
  if (!raw) return EMPTY_PREFS;
  let data: unknown;
  try {
    data = JSON.parse(decodeURIComponent(raw));
  } catch {
    return EMPTY_PREFS;
  }
  const out: Prefs = { people: [], topics: [], saved: [] };
  for (const k of KEYS) {
    const list = (data as Record<string, unknown> | null)?.[k];
    if (Array.isArray(list)) out[k] = [...new Set(list.filter((v): v is string => typeof v === "string" && ID.test(v)))].slice(0, MAX);
  }
  return out;
}

export const serializePrefs = (p: Prefs) => encodeURIComponent(JSON.stringify(p));

/** Adds `id` to the front of the list, or removes it when present. */
export function togglePref(p: Prefs, key: PrefKey, id: string): Prefs {
  const list = p[key];
  if (list.includes(id)) return { ...p, [key]: list.filter((x) => x !== id) };
  const next = { ...p, [key]: [id, ...list] };
  if (list.length >= MAX || serializePrefs(next).length > 4000) return p;
  return next;
}
