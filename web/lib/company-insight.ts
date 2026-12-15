export type Stance = { bull: number; bear: number; neutral: number };
type Talk = { d7: number; p7: number };

// ponytail: a hand-kept list plus name patterns. An agent-made regulator with an unusual name slips through
// until it is added here; move to an `org_kind` on the entity if this list keeps growing.
const NOT_COMPANIES = new Set([
  "o:sec", "o:cftc", "o:occ", "o:fdic", "o:doj", "o:ecb", "o:bls", "o:finra", "o:imf", "o:fca", "o:esma", "o:mas",
  "o:european-union", "o:us-treasury", "o:white-house", "o:hagens-berman",
]);
const LAW_FIRM = /\b(LLP|Law (Firm|Offices?|Group)|Attorneys)\b|,? P\.C\.?$/i;
const STATE_BODY = new RegExp([
  "Federal Reserve", "Central Bank", "Bank of (England|Japan|Canada|Korea|Israel|Russia|Italy|France|Spain|Mexico)",
  "Bundesbank", "Monetary Authority", "(Department|Ministry|Bureau|Office) of", "\\w+ Department$",
  "Commission$", "Administration$", "Regulatory Authority", "Parliament", "Congress$", "Senate$", "Supreme Court",
].map(p => `\\b${p}`).join("|"), "i");

/** Regulators, central banks, government bodies and law firms are organisations people talk about, not companies. */
export function isCompany(e: { id: string; name: string }): boolean {
  return !NOT_COMPANIES.has(e.id) && !LAW_FIRM.test(e.name) && !STATE_BODY.test(e.name);
}

/** Below this many sided claims a lean is noise. */
const MIN_SIDED = 3;

export function lean(s: Stance): "bullish" | "bearish" | "contested" | null {
  const sided = s.bull + s.bear;
  if (sided < MIN_SIDED) return null;
  const net = (s.bull - s.bear) / sided;
  return net > 0.2 ? "bullish" : net < -0.2 ? "bearish" : "contested";
}

export type Boards<T> = { talked: T[]; heating: (T & { heat: number })[]; bullish: T[]; contested: T[] };

/**
 * The four answers the page leads with. Heating compares shares of all company talk, not raw counts:
 * claim volume swings with the pipeline, so a company heats only when its slice of the week grows.
 */
export function boards<T extends Stance & Talk>(rows: T[], n = 3): Boards<T> {
  const sum = (k: "d7" | "p7") => rows.reduce((t, r) => t + r[k], 0) || 1;
  const [now, before] = [sum("d7"), sum("p7")];
  const top = (list: T[], score: (r: T) => number) => [...list].sort((a, b) => score(b) - score(a)).slice(0, n);
  const sided = rows.filter(r => r.bull + r.bear >= MIN_SIDED);
  return {
    talked: top(rows.filter(r => r.d7 > 0), r => r.d7),
    heating: top(rows.filter(r => r.d7 >= 5 && r.p7 > 0), r => r.d7 / r.p7)
      .map(r => ({ ...r, heat: (r.d7 / now) / (r.p7 / before) }))
      .filter(r => r.heat >= 1.5),
    bullish: top(sided.filter(r => lean(r) === "bullish"), r => r.bull / (r.bull + r.bear) + r.bull / 1000),
    contested: top(sided.filter(r => lean(r) === "contested"), r => r.bull + r.bear),
  };
}

const count = (n: number, word: string) => `${n.toLocaleString("en-US")} ${n === 1 ? word : word === "person" ? "people" : `${word}s`}`;

/** The week on a company in two or three sentences, from counts alone. */
export function summarize(c: Stance & { name: string; d7: number; people: number; voices: string[]; story?: { title: string; claims: number } }): string {
  const who = c.voices.slice(0, 2).join(" and ");
  const side = lean(c);
  return [
    `${count(c.d7, "claim")} this week${c.people ? ` from ${count(c.people, "person")}` : ""}${who ? `, led by ${who}` : ""}.`,
    side === null ? `Almost nobody has taken a side on ${c.name} yet.`
      : `Opinions on ${c.name} ${side === "contested" ? "are split" : `lean ${side}`}, ${c.bull} bullish to ${c.bear} bearish.`,
    c.story && `The main story is “${c.story.title}” with ${count(c.story.claims, "claim")}.`,
  ].filter(Boolean).join(" ");
}
