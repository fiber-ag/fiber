import type { ClaimView } from "./claims.ts";

export const RESULTS = ["Stories", "People", "Topics", "Statements"] as const;
type ResultType = (typeof RESULTS)[number];

export function resultType(request: string | undefined, has: Record<ResultType, boolean>, preferStatements: boolean) {
  return RESULTS.find((type) => type.toLowerCase() === request)
    ?? (preferStatements && has.Statements ? "Statements" : RESULTS.find((type) => has[type]));
}

// A single typo, including two neighboring letters in the wrong order.
// Keep ambiguous names and short symbols out of spelling suggestions.
export function suggestName(query: string, names: string[]) {
  const q = query.toLowerCase();
  if (q.length < 5) return null;
  const matches = new Map<string, string>();
  for (const name of names) {
    const n = name.toLowerCase();
    if (n === q) return null;
    if (Math.abs(n.length - q.length) > 1) continue;
    let i = 0;
    while (i < q.length && q[i] === n[i]) i++;
    const match = n.length > q.length ? n.slice(i + 1) === q.slice(i)
      : n.length < q.length ? n.slice(i) === q.slice(i + 1)
      : n.slice(i + 1) === q.slice(i + 1)
        || (n[i] === q[i + 1] && n[i + 1] === q[i] && n.slice(i + 2) === q.slice(i + 2));
    if (match) matches.set(n, name);
  }
  return matches.size === 1 ? [...matches.values()][0] : null;
}

/** Fold repeat mentions from the same voice and original report on this page. Never merge unrelated sources or anonymous speakers. */
export function groupMentions(claims: ClaimView[]) {
  const groups = new Map<string, ClaimView[]>();
  for (const c of claims) {
    const speaker = c.speakers.length === 1 && c.speakers[0].entity_id;
    const report = c.evidence.find((e) => !e.re_report_of)?.episode;
    const key = speaker && report && report.kind !== "stream"
      ? JSON.stringify([speaker, report.id])
      : c.id;
    const group = groups.get(key);
    if (group) group.push(c);
    else groups.set(key, [c]);
  }
  return [...groups.values()];
}
