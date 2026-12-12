/** One field of a data entity. `ref` names the entity a key points at. */
export type Field = { name: string; type: string; note?: string; key?: "pk" | "fk"; ref?: string };

/**
 * A shape of data at one point of a pipeline. `where` says where it lives (an event, a box table, a Fiber table).
 * `table` is set for Fiber tables, whose plain field names are checked against db/migrations. `updates` marks a step
 * that sets fields on an entity an earlier step made.
 */
export type Entity = { name: string; where: string; table?: string; updates?: boolean; fields: Field[] };

export type Band = "box" | "https" | "fiber";

/** One process: what runs it, what it does, and the data it produces. */
export type Step = { band: Band; role: "in" | "step" | "out"; title: string; runs: string; does: string; produces: Entity[]; live?: string };

export type Pipeline = { id: string; label: string; summary: string; steps: Step[] };
