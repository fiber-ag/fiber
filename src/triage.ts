import type { AliasRow, Mode } from './registry.ts';

export type Mention = { entity_id: string; alias: string };
export type Matcher = (text: string) => Mention[];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `$` counts as part of a word on the left so "$TRUMP" never also yields a bare "TRUMP" match.
function compile(aliases: string[], flags: string): RegExp | null {
  if (aliases.length === 0) return null;
  const alts = [...aliases].sort((a, b) => b.length - a.length).map(escape).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}_$])(?:${alts})(?![\\p{L}\\p{N}_])`, `gu${flags}`);
}

export function buildMatcher(rows: AliasRow[]): Matcher {
  const passes = (['word_ci', 'exact_cs'] as Mode[]).map((mode) => {
    const key = mode === 'word_ci' ? (s: string) => s.toLowerCase() : (s: string) => s;
    const byKey = new Map<string, AliasRow[]>();
    for (const row of rows.filter((r) => r.mode === mode)) {
      byKey.set(key(row.alias), [...(byKey.get(key(row.alias)) ?? []), row]);
    }
    return { key, byKey, re: compile([...byKey.values()].map((r) => r[0].alias), mode === 'word_ci' ? 'i' : '') };
  });

  return (text) => {
    const hits = new Map<string, Mention>();
    for (const { key, byKey, re } of passes) {
      for (const m of re ? text.matchAll(re) : []) {
        for (const row of byKey.get(key(m[0])) ?? []) {
          if (!hits.has(row.entity_id)) hits.set(row.entity_id, { entity_id: row.entity_id, alias: row.alias });
        }
      }
    }
    return [...hits.values()];
  };
}

// A publisher's own feed is about the publisher even when an item never names it ("Bank rate increased to 4%").
export function withPublisher(match: Matcher, entity_id: string, source_id: string): Matcher {
  return (text) => {
    const hits = match(text);
    return hits.some((h) => h.entity_id === entity_id) ? hits : [{ entity_id, alias: `source:${source_id}` }, ...hits];
  };
}
