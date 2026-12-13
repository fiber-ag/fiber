/** One field of a data entity. `ref` names the entity a key points at. */
export type Field = { name: string; type: string; note?: string; key?: "pk" | "fk"; ref?: string };

/**
 * A shape of data at one point of a pipeline. `where` says where it lives (an event, a box table, a Fiber table).
 * `table` is set for Fiber tables, whose plain field names are checked against db/migrations. `updates` marks a step
 * that sets fields on an entity an earlier step made.
 */
export type Entity = { name: string; where: string; table?: string; updates?: boolean; fields: Field[] };

export type Band = "box" | "https" | "fiber";

/** What a step on the box works from: the sound, the picture, or who the voices are. Steps of different lanes run side by side. */
export type Lane = "audio" | "picture" | "names";

/**
 * One process: what runs it, what it does, and the data it produces. A pipeline is a graph: `after` names the steps
 * whose output this one reads, and defaults to the step listed before it. A step may only follow steps listed earlier.
 * `optional` is the condition under which the step runs at all.
 */
export type Step = {
  id: string;
  band: Band;
  role: "in" | "step" | "out";
  title: string;
  runs: string;
  does: string;
  produces: Entity[];
  after?: string[];
  lane?: Lane;
  optional?: string;
  /** The key of this step's line in the page's live status, for a pipeline that has one. */
  live?: string;
};

export type Pipeline = { id: string; label: string; summary: string; steps: Step[] };
