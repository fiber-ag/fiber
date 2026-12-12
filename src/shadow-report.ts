import { passes } from './pipeline/review.ts';

// The part of each step's answer that changes what the pipeline does; a shadow model agrees when this matches.
// Steps absent here (story-brief) have no decision field and are read by hand.
export const DECISIONS: Record<string, (output: any) => string> = {
  // `same` and `re_report` both merge, so only merge-or-not counts.
  resolve: (o) => (o.verdict === 'different' ? 'no-merge' : 'merge'),
  review: (o) => o.reviews.filter((v: any) => !passes(v)).map((v: any) => v.key).sort().join(','),
  clean: (o) => o.edits.map((e: any) => e.edit).sort().join(','),
};

// A shadow call that failed, including an answer that failed parsing, has no answer to compare.
export const pairOf = (r: { main: unknown; shadow: unknown; shadow_error?: string | null }) => ({ main: r.main, shadow: r.shadow_error ? null : r.shadow });

// A pair whose shadow call failed (shadow null) is left out: a failure is not a disagreement.
export function agreement(step: string, pairs: { main: unknown; shadow: unknown }[]) {
  const decide = DECISIONS[step];
  if (!decide) throw new Error(`no decision field for ${step}`);
  const disagreements: number[] = [];
  let n = 0;
  pairs.forEach(({ main, shadow }, i) => {
    if (main == null || shadow == null) return;
    n++;
    if (decide(main) !== decide(shadow)) disagreements.push(i);
  });
  return { n, agree: n - disagreements.length, rate: n ? (n - disagreements.length) / n : null, disagreements };
}
