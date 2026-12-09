import type { Db } from '../db/pool.ts';
import type { RunClaude } from '../llm.ts';
import { briefsOnce, type BriefsSummary } from './brief.ts';
import { retireStories, storiesOnce, storyMergeOnce, type StoriesSummary, type StoryMergeSummary } from './stories.ts';

export type StoryStagesSummary = { stories: StoriesSummary; retired: number; merge: StoryMergeSummary | null; briefs: BriefsSummary };

/** Files claims into stories, retires idle ones, merges duplicates at most once a day, then writes briefs. */
export async function storyStagesOnce(db: Db, { limit = null, run, since }: { limit?: number | null; run?: RunClaude; since?: Date } = {}): Promise<StoryStagesSummary> {
  const stories = await storiesOnce(db, { limit, run, since });
  const retired = await retireStories(db);
  const ranToday = (await db.query(`select exists (select 1 from llm_calls where step = 'story-merge' and error is null and created_at > now() - interval '24 hours') as ran`)).rows[0].ran as boolean;
  const merge = ranToday ? null : await storyMergeOnce(db, { run });
  const briefs = await briefsOnce(db, { run, limit });
  return { stories, retired, merge, briefs };
}

export function storyStageLines(s: StoryStagesSummary, bold: string, reset: string): string[] {
  const m = s.merge;
  return [
    `${bold}stories${reset}: ${s.stories.calls} calls, ${s.stories.filed} filed, ${s.stories.created} new, ${s.stories.none} none, ${s.stories.errors} errors, ${s.retired} retired, cost_usd ${s.stories.cost_usd.toFixed(4)}`,
    m ? `${bold}story-merge${reset}: ${m.pairs} pairs, ${m.calls} calls, ${m.merged} merged, cost_usd ${m.cost_usd.toFixed(4)}` : `${bold}story-merge${reset}: skipped, ran within 24h`,
    `${bold}briefs${reset}: ${s.briefs.calls} calls, ${s.briefs.written} written, ${s.briefs.rejected} rejected, cost_usd ${s.briefs.cost_usd.toFixed(4)}`,
  ];
}
