import "server-only";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pool } from "./db.ts";

/** What each agent does, in pipeline order. Agents seen in llm_calls but missing here still list, under "Other". */
export const AGENT_INFO: Record<string, { name: string; group: "Pipeline" | "Quality" | "Profiles" | "Legacy"; job: string }> = {
  noise: { name: "Noise removal", group: "Pipeline", job: "Labels each live stream turn as conversation, promo, prompting or replay, so only conversation is argued. Recorded videos skip it: every turn is read." },
  arguments: { name: "Arguments", group: "Pipeline", job: "Reads one article or stream window and files its claims, premises and support/attack links." },
  resolve: { name: "Resolution", group: "Pipeline", job: "Decides whether two similar claims are the same claim, a re-report, or different." },
  events: { name: "Events", group: "Pipeline", job: "Links each claim to the dated events it refers to, creating events it names for the first time." },
  review: { name: "Review", group: "Quality", job: "Scores filed claims on grounded, faithful, entities, target, outlet and prediction; failures become lessons." },
  clean: { name: "Cleaning", group: "Quality", job: "Proposes typed edits from review findings; every applied edit is a revision that can be undone." },
  classify: { name: "Classify", group: "Quality", job: "Tags claims with the markets and tokens they move." },
  roles: { name: "Roles", group: "Profiles", job: "Pulls a person's current titles and organisations for their profile." },
  activities: { name: "Activities", group: "Profiles", job: "Summarises what an entity has been doing from its recent claims." },
  "person-match": { name: "Person match", group: "Profiles", job: "Picks the Wikidata person, if any, that a speaker name refers to." },
  extract: { name: "Extract (v1 pipeline)", group: "Legacy", job: "The first pipeline: one call per article that filed signals. Replaced by Arguments." },
  gate: { name: "Gate (v1 pipeline)", group: "Legacy", job: "Decided whether an article was worth extracting. Replaced by triage and Arguments." },
  wallet: { name: "Wallet", group: "Legacy", job: "Labelled treasury wallets." },
  speaker: { name: "Speaker detection", group: "Legacy", job: "Named the voices in a stream transcript. Replaced by the stream box, which names voices from captions and the transcript." },
  speakers: { name: "Speakers (v1 pipeline)", group: "Legacy", job: "Named the speakers of a stream session. Replaced by the stream box." },
};

const PROMPTS = path.join(process.cwd(), "..", "prompts");
const TOTAL = `coalesce((usage->>'input_tokens')::bigint, 0) + coalesce((usage->>'cache_creation_input_tokens')::bigint, 0)
  + coalesce((usage->>'cache_read_input_tokens')::bigint, 0) + coalesce((usage->>'output_tokens')::bigint, 0)`;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS"Z"'`;
const STATS = `count(*)::int as calls, count(error)::int as errors, coalesce(sum((usage->>'cost_usd')::float8), 0)::float8 as cost,
  coalesce(sum(${TOTAL}), 0)::float8 as tokens, coalesce(avg(duration_ms), 0)::float8 as "avgMs",
  to_char(max(created_at) at time zone 'UTC', ${ISO}) as "lastAt"`;

export type Stats = { calls: number; errors: number; cost: number; tokens: number; avgMs: number; lastAt: string | null };
export type AgentRow = Stats & { id: string; models: string[]; current: string };
export type VersionRow = Stats & { version: string; models: string[]; file: string | null; pass: number | null; reviewed: number; evalCalls: number };
export type CallRow = { id: string; at: string; version: string; model: string; subject: string; title: string | null; error: string | null; dropped: string[] | null; tokens: number; cost: number; ms: number | null };
export type Lesson = { id: string; scope: string; body: string; status: string; origin: string; at: string };

/** Prompt file versions on disk for an agent, newest first by name. Empty when the agent has no prompt folder. */
async function promptFiles(id: string): Promise<string[]> {
  try {
    return (await readdir(path.join(PROMPTS, id))).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort().reverse();
  } catch {
    return [];
  }
}

// Some agents log their version with their name in front ("gate-v1"); the file is still prompts/gate/v1.md.
const fileFor = (id: string, version: string, files: string[]) => {
  const bare = version.startsWith(`${id}-`) ? version.slice(id.length + 1) : version;
  return files.includes(bare) ? bare : null;
};

/** Every agent that has made a call, with totals and the prompt version of its latest call. */
export async function listAgents(): Promise<AgentRow[]> {
  const { rows } = await pool.query<AgentRow>(
    `select step as id, ${STATS}, array_agg(distinct coalesce(model, '-')) as models,
            (array_agg(prompt_version order by id desc))[1] as current
     from llm_calls where subject_kind is distinct from 'eval' and step not like '%:shadow' group by step order by max(created_at) desc`,
  );
  return rows;
}

/** One agent: totals, every prompt version (from calls and from disk), recent calls, and its lessons. */
export async function agentDetail(id: string) {
  const [files, totals, versions, calls, lessons, evals] = await Promise.all([
    promptFiles(id),
    pool.query<Stats & { models: string[]; current: string | null }>(
      `select ${STATS}, array_agg(distinct coalesce(model, '-')) filter (where model is not null) as models,
              (array_agg(prompt_version order by id desc))[1] as current
       from llm_calls where step = $1 and subject_kind is distinct from 'eval'`,
      [id],
    ),
    pool.query<Omit<VersionRow, "file">>(
      `with r as (
         select a.prompt_version as version, count(*)::int as reviewed,
                avg(((v->>'grounded')::bool and (v->>'faithful')::bool and (v->>'entities')::bool and (v->>'target')::bool
                     and (v->>'no_outlet')::bool and coalesce((v->>'prediction')::bool, true))::int)::float8 as pass
         from llm_calls rv join llm_calls a on a.id::text = rv.subject_id, jsonb_array_elements(rv.output->'reviews') v
         where rv.step = 'review' and rv.subject_kind = 'call' and rv.error is null and a.step = $1 group by 1)
       select c.prompt_version as version, ${STATS.replace(/\b(usage|error|duration_ms|created_at)\b/g, "c.$1")},
              array_agg(distinct coalesce(c.model, '-')) as models, max(r.pass) as pass, coalesce(max(r.reviewed), 0)::int as reviewed
       from llm_calls c left join r on r.version = c.prompt_version
       where c.step = $1 and c.subject_kind is distinct from 'eval' group by 1 order by max(c.created_at) desc`,
      [id],
    ),
    pool.query<CallRow>(
      `select c.id::text, to_char(c.created_at at time zone 'UTC', ${ISO}) as at, c.prompt_version as version, coalesce(c.model, '-') as model,
              coalesce(c.subject_kind || ' ' || c.subject_id, c.item_id, '-') as subject,
              coalesce(e.title, i.title) as title, c.error, c.dropped,
              (${TOTAL.replace(/usage/g, "c.usage")})::float8 as tokens, coalesce((c.usage->>'cost_usd')::float8, 0) as cost, c.duration_ms as ms
       from llm_calls c
       left join episodes e on c.subject_kind = 'episode' and e.id::text = c.subject_id
       left join items i on i.id = c.item_id
       where c.step = $1 and c.subject_kind is distinct from 'eval' order by c.id desc limit 30`,
      [id],
    ),
    pool.query<Lesson>(
      `select id::text, scope_kind || ' ' || coalesce(scope_id, '') as scope, body, status, origin, to_char(created_at at time zone 'UTC', ${ISO}) as at
       from memories where agent_id = $1 order by status = 'active' desc, id desc limit 50`,
      [id],
    ),
    pool.query<{ version: string; n: number }>(
      `select prompt_version as version, count(*)::int as n from llm_calls where step = $1 and subject_kind = 'eval' group by 1`,
      [id],
    ),
  ]);
  const evalCalls = new Map(evals.rows.map((r) => [r.version, r.n]));
  const seen = new Set<string>();
  const rows: VersionRow[] = versions.rows.map((v) => {
    const file = fileFor(id, v.version, files);
    if (file) seen.add(file);
    return { ...v, file, evalCalls: evalCalls.get(v.version) ?? 0 };
  });
  // Prompt files never used in a call (drafts, or an agent that has not run yet) still show.
  for (const f of files) if (!seen.has(f)) rows.push({ version: f, file: f, models: [], calls: 0, errors: 0, cost: 0, tokens: 0, avgMs: 0, lastAt: null, pass: null, reviewed: 0, evalCalls: evalCalls.get(f) ?? 0 });
  const t = totals.rows[0];
  return { id, info: AGENT_INFO[id] ?? null, totals: t, current: t.current, versions: rows, calls: calls.rows, lessons: lessons.rows, hasPrompts: files.length > 0 };
}

/** The text of one prompt file (with any shared partials expanded), or null. `version` must be one of the agent's files, so no path leaves prompts/. */
export async function readPrompt(id: string, version: string): Promise<string | null> {
  if (id.startsWith("_")) return null;
  const files = await promptFiles(id);
  if (!files.includes(version)) return null;
  const raw = await readFile(path.join(PROMPTS, id, `${version}.md`), "utf8");
  const matches = [...raw.matchAll(/\{\{>\s*([\w-]+)\s*\}\}/g)];
  if (!matches.length) return raw;
  const names = [...new Set(matches.map((m) => m[1]))];
  const partials = new Map(await Promise.all(names.map(async (name) => [
    name,
    (await readFile(path.join(PROMPTS, "_shared", `${name}.md`), "utf8")).trimEnd(),
  ] as const)));
  return raw.replace(/\{\{>\s*([\w-]+)\s*\}\}/g, (_m, name: string) => partials.get(name)!);
}

/** Agent ids that exist: any step with calls, or any prompt folder. Guards the [id] route against arbitrary paths. */
export async function agentExists(id: string): Promise<boolean> {
  if (!/^[\w:-]+$/.test(id) || id.startsWith("_")) return false;
  if ((await promptFiles(id)).length) return true;
  return (await pool.query("select 1 from llm_calls where step = $1 limit 1", [id])).rowCount! > 0;
}
