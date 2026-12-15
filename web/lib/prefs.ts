/** Saved claim IDs kept in the reader's browser. */
export type Prefs = { saved: string[] };

export const PREFS_COOKIE = "fiber_prefs";
export const EMPTY_PREFS: Prefs = { saved: [] };
const MAX = 150;
const CLAIM_ID = /^[\w:.\-]{1,120}$/;

/** Old cookies retain their saves and discard retired preference lists. */
export function parsePrefs(raw: string | null | undefined): Prefs {
  if (!raw) return EMPTY_PREFS;
  let data: unknown;
  try {
    data = JSON.parse(decodeURIComponent(raw));
  } catch {
    return EMPTY_PREFS;
  }
  const saved = (data as Record<string, unknown> | null)?.saved;
  return { saved: Array.isArray(saved)
    ? [...new Set(saved.filter((v): v is string => typeof v === "string" && CLAIM_ID.test(v)))].slice(0, MAX)
    : [] };
}

export const serializePrefs = (p: Prefs) => encodeURIComponent(JSON.stringify({ saved: p.saved }));

export function togglePref(p: Prefs, id: string): Prefs {
  if (p.saved.includes(id)) return { saved: p.saved.filter((x) => x !== id) };
  const next = { saved: [id, ...p.saved] };
  if (p.saved.length >= MAX || serializePrefs(next).length > 4000) return p;
  return next;
}
