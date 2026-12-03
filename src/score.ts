export type Labelled = { major: boolean; show: boolean; label_major: boolean; duplicate: boolean };
export type Ratio = { n: number; of: number };

export function score(rows: Labelled[]) {
  const count = (keep: (r: Labelled) => boolean) => rows.filter(keep).length;
  const bothMajor = count((r) => r.major && r.label_major);
  return {
    precision: { n: count((r) => r.show), of: rows.length },
    majorPrecision: { n: bothMajor, of: count((r) => r.major) },
    majorRecall: { n: bothMajor, of: count((r) => r.label_major) },
    duplicateRate: { n: count((r) => r.duplicate), of: rows.length },
  };
}

export function pct({ n, of }: Ratio): string {
  return `${of ? `${((100 * n) / of).toFixed(1)}%` : '-'} (${n}/${of})`;
}
