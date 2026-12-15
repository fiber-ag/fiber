import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import { ARGUMENTS_PROMPT } from './arguments.ts';
import { briefsOnce, type BriefsSummary } from './brief.ts';
import { debatesOnce, type DebatesSummary } from './debate.ts';
import { pendingEpisodeCount } from './run.ts';
import { retireStories, storiesOnce, storyMergeOnce, type StoriesSummary, type StoryMergeSummary } from './stories.ts';

// held: episodes still waiting for the arguments prompt; when above zero no story stage ran and the rest is null.
export type StoryStagesSummary = { held: number; stories: StoriesSummary | null; retired: number; merge: StoryMergeSummary | null; briefs: BriefsSummary | null; debates: DebatesSummary | null };

/**
 * Files claims into stories, retires idle ones, merges duplicates at most once a day, writes briefs, then groups each debated topic's voices by argument.
 * With `holdForArguments`, nothing runs while an article episode in that window waits for the current arguments prompt:
 * its claims are about to be retracted and replaced, and filing them first would file them twice.
 */
export async function storyStagesOnce(
  db: Db, { limit = null, run, since, holdForArguments, skipStaleArgsMaxAgeDays = null, concurrency = 1 }:
    { limit?: number | null; run?: RunClaude; since?: Date; holdForArguments?: { maxAgeDays: number | null; version?: string }; skipStaleArgsMaxAgeDays?: number | null; concurrency?: number } = {},
): Promise<StoryStagesSummary> {
  if (holdForArguments) {
    const held = await pendingEpisodeCount(db, holdForArguments.version ?? ARGUMENTS_PROMPT, holdForArguments.maxAgeDays);
    if (held) return { held, stories: null, retired: 0, merge: null, briefs: null, debates: null };
  }
  const stories = await storiesOnce(db, { limit, run, since, skipStaleArgsMaxAgeDays });
  const retired = await retireStories(db);
  const ranToday = (await db.query(`select exists (select 1 from llm_calls where step = 'story-merge' and error is null and created_at > now() - interval '24 hours') as ran`)).rows[0].ran as boolean;
  const merge = ranToday ? null : await storyMergeOnce(db, { run });
  const briefs = await briefsOnce(db, { run, limit, concurrency });
  const debates = await debatesOnce(db, { run });
  return { held: 0, stories, retired, merge, briefs, debates };
}

export function storyStageLines(s: StoryStagesSummary, bold: string, reset: string): string[] {
  if (!s.stories || !s.briefs) return [`${bold}stories${reset}: held, ${s.held} episodes still wait for the arguments prompt`];
  const m = s.merge;
  return [
    `${bold}stories${reset}: ${s.stories.calls} calls, ${s.stories.filed} filed, ${s.stories.created} new, ${s.stories.none} none, ${s.stories.errors} errors, ${s.retired} retired, cost_usd ${s.stories.cost_usd.toFixed(4)}`,
    m ? `${bold}story-merge${reset}: ${m.pairs} pairs, ${m.calls} calls, ${m.merged} merged, cost_usd ${m.cost_usd.toFixed(4)}` : `${bold}story-merge${reset}: skipped, ran within 24h`,
    `${bold}briefs${reset}: ${s.briefs.calls} calls, ${s.briefs.written} written, ${s.briefs.rejected} rejected, cost_usd ${s.briefs.cost_usd.toFixed(4)}`,
    ...(s.debates ? [`${bold}debates${reset}: ${s.debates.calls} calls, ${s.debates.written} written, ${s.debates.rejected} rejected, cost_usd ${s.debates.cost_usd.toFixed(4)}`] : []),
  ];
}
