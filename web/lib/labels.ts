export type Label = { show: boolean; major: boolean; duplicate: boolean };
export type LabelKey = "y" | "n" | "m" | "d";

/** The same keys and rows as `fiber label`, so `fiber score` reads labels from either place alike. */
export const LABEL_KEYS: Record<LabelKey, Label> = {
  y: { show: true, major: false, duplicate: false },
  n: { show: false, major: false, duplicate: false },
  m: { show: true, major: true, duplicate: false },
  d: { show: false, major: false, duplicate: true },
};

export const LABEL_BUTTONS: { key: LabelKey; glyph: string; title: string }[] = [
  { key: "y", glyph: "✓", title: "Show" },
  { key: "n", glyph: "✗", title: "Hide" },
  { key: "m", glyph: "★", title: "Major" },
  { key: "d", glyph: "⧉", title: "Duplicate" },
];

export function labelKey(l: Label | null): LabelKey | null {
  if (!l) return null;
  if (l.duplicate) return "d";
  if (!l.show) return "n";
  return l.major ? "m" : "y";
}

/** The body of POST /api/labels, or why it is refused. */
export function parseLabelRequest(body: unknown): { signalId: number; key: LabelKey } | { error: string } {
  if (typeof body !== "object" || body === null) return { error: "body must be a JSON object" };
  const { signalId, key } = body as Record<string, unknown>;
  if (typeof signalId !== "number" || !Number.isSafeInteger(signalId) || signalId <= 0) return { error: "signalId must be a positive integer" };
  if (typeof key !== "string" || !Object.hasOwn(LABEL_KEYS, key)) return { error: "key must be one of y, n, m, d" };
  return { signalId, key: key as LabelKey };
}
