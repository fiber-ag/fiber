// Plain-language meaning of every code check that can drop part of an agent's answer, keyed by agent step. The
// reasons arrive masked (ids become N or …), as monitor() groups them.

/** What a drop says about the pipeline: an agent mistake the code caught, a guard refusing a wrong merge, or a no-op. */
export type DropKind = "caught" | "guard" | "harmless";
export type AgentChecks = { title: string; kind: DropKind; intro: string; rules: [RegExp, string, string][] };

export const CHECKS: Record<string, AgentChecks> = {
  arguments: {
    title: "Claim checks",
    kind: "caught",
    intro: "Before a drafted claim is filed, code checks it against the source. These are the agent's mistakes the code caught; the rest of the claim is still filed unless the whole claim fails.",
    rules: [
      [/^no evidence$/, "Claim thrown out", "None of its quotes could be found in the source, so nothing backs it."],
      [/^no entity$/, "Claim thrown out", "It is not about any known coin, company or person."],
      [/^quote not in span/, "Quote removed", "The quoted words do not appear in the passage the agent cited."],
      [/^speaker .* is not a candidate/, "Speaker removed", "The agent named a speaker who is not a known person or organisation in this source."],
      [/^target_time not after said_at$/, "Prediction rejected", "Its deadline falls before the moment it was said."],
      [/^link .* dropped$/, "Support/attack link removed", "It pointed at a claim that did not survive the checks."],
      [/^stance on non-tradable/, "Bull/bear stance removed", "The entity cannot be traded, so there is no price to be bullish or bearish on."],
      [/^price prediction on non-asset/, "Price prediction rejected", "It forecasts a price for something that has none."],
      [/^target .* not allowed$/, "Claim thrown out", "Its measure is not one Fiber tracks."],
      [/^kind .* (not allowed|does not match prediction)$/, "Claim thrown out", "Its kind (fact, opinion, prediction) does not fit what it says."],
    ],
  },
  resolve: {
    title: "Merge guard",
    kind: "guard",
    intro: "The resolution agent said two claims from different sources are the same claim. Code refused to merge them because they would be proven right or wrong differently. This is the guard doing its job, not a failure.",
    rules: [
      [/stance differs$/, "Opposite views", "One is bullish and the other bearish or neutral."],
      [/only one has a prediction$/, "Only one is a forecast", "One makes a checkable prediction, the other does not."],
      [/target_time differs$/, "Different deadlines", "Both forecast, but by different dates."],
      [/only one has a condition$/, "Only one is conditional", "One holds only if something else happens first."],
      [/condition differs$/, "Different conditions", "They depend on different things happening first."],
      [/threshold differs$/, "Different levels", "They name a different price, amount or bar."],
      [/direction differs$/, "Opposite directions", "One says up, the other says down."],
      [/(prediction type differs|target .*)$/, "Different measures", "They forecast different things, such as price against flows."],
      [/^event .* not a candidate$/, "Unknown event", "The agent linked an event that was not on offer."],
      [/^event .*: (no date|bad date)/, "Event without a date", "An event needs a valid date to be placed on the timeline."],
    ],
  },
  story: {
    title: "Story filing",
    kind: "harmless",
    intro: "The story desk picked a claim that was retracted or merged into another before it could be filed. The claim is simply skipped.",
    rules: [[/no longer live$/, "Claim gone before filing", "It was retracted or merged while the story desk was working."]],
  },
};

/** The title and meaning of one masked drop reason, or the raw reason when no rule describes it yet. */
export function explainDrop(step: string, reason: string): { title: string; meaning: string | null } {
  const hit = CHECKS[step]?.rules.find(([re]) => re.test(reason));
  return hit ? { title: hit[1], meaning: hit[2] } : { title: reason, meaning: null };
}

/** What each review check asks, in the words of the review prompt. */
export const REVIEW_CHECKS: Record<string, [string, string]> = {
  grounded: ["Grounded", "Everything the claim says is in the quoted source."],
  faithful: ["Faithful", "Right speaker, same meaning, no more certainty than they expressed."],
  entities: ["Entities", "Tagged with its main subject and nothing it is not about."],
  target: ["Target", "Measured on the right thing (price, flows, adoption…)."],
  prediction: ["Prediction", "A forecast is checkable the way the speaker meant it."],
  no_outlet: ["No outlet", "Not credited to the news site that carried it."],
};
