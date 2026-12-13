import assert from "node:assert/strict";
import { test } from "node:test";
import { STREAM_PROMPT, VIDEO_PROMPT } from "../src/pipeline/arguments.ts";
import { BRIEF_PROMPT } from "../src/pipeline/brief.ts";
import { MIN_ARTICLE_CHARS, SHORT_EPISODE_SQL } from "../src/pipeline/episodes.ts";
import { REVIEW_PROMPT, VIDEO_REVIEW_PROMPT } from "../src/pipeline/review.ts";
import { ELIGIBLE_SQL, STORY_PROMPT } from "../src/pipeline/stories.ts";
import { WIDE_GATE_VERSION } from "../src/gate.ts";
import { WINDOW_S } from "../src/pipeline/run.ts";
import * as web from "../web/lib/queues.ts";

test("queue counts use the pipeline's prompt versions and story eligibility rule", () => {
  assert.deepEqual(web.V, {
    gate: WIDE_GATE_VERSION,
    stream: STREAM_PROMPT,
    video: VIDEO_PROMPT,
    review: REVIEW_PROMPT,
    videoReview: VIDEO_REVIEW_PROMPT,
    story: STORY_PROMPT,
    brief: BRIEF_PROMPT,
  });
  assert.equal(web.ELIGIBLE_SQL, ELIGIBLE_SQL);
  assert.ok(web.SHORT_EPISODES.includes(`where ${SHORT_EPISODE_SQL("e.id")})`), "web short_episodes mirrors SHORT_EPISODE_SQL");
  assert.equal(web.MIN_ARTICLE_CHARS, MIN_ARTICLE_CHARS);
  assert.equal(web.WINDOW_S, WINDOW_S);
});
