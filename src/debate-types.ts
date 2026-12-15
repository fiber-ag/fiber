/** One sub-question a topic's voices argue over: each side's position on it and the claims grouped under it. */
export type DebateArgument = { title: string; bullish: string; bearish: string; claims: string[] };
/** The `topic_debates.body` shape. */
export type DebateBody = { arguments: DebateArgument[] };
