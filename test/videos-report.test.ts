import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatVideosReport, videosReport } from '../src/videos/report.ts';
import { withSchema } from './schema.ts';

test('videosReport splits extraction and verdict cost', () => withSchema('vf_report', async (db) => {
  const VID_SESSION = '00000000-0000-0000-0000-0000000000f1';
  const LIVE_SESSION = '00000000-0000-0000-0000-0000000000f2';
  await db.query(`
    insert into sources (id, kind, url, tier) values
      ('yt', 'stream', 'https://youtube.com/@solana', 2),
      ('rss', 'rss', 'https://example.com/feed', 1);
    insert into entities (id, type, name) values ('p:greg', 'person', 'Greg Osuri'), ('cg:solana', 'asset', 'Solana');
    insert into stream_sessions (id, source_id, video_id, started_at, status, asr_model) values
      ('${VID_SESSION}', 'yt', 'v1', '2024-09-01T10:00:00Z', 'stopped', 'youtube-captions:manual'),
      ('${LIVE_SESSION}', 'yt', 'live1', '2024-09-02T10:00:00Z', 'stopped', 'whisper');
    insert into videos (video_id, source_id, title, status, duration_s, session_id, speaker_id) values
      ('v1', 'yt', 'Keynote - Greg Osuri (Akash)', 'fetched', 7200, '${VID_SESSION}', 'p:greg'),
      ('v2', 'yt', 'Pending talk', 'pending', 1800, null, null),
      ('v3', 'yt', 'No caps talk', 'no_captions', 600, null, null),
      ('v4', 'yt', 'Blocked talk', 'blocked', 600, null, null);
    insert into episodes (id, source_id, kind, url, title, published_at, stream_session_id) values
      (10, 'yt', 'stream', 'https://youtube.com/watch?v=v1', 'Keynote - Greg Osuri (Akash)', '2024-09-01T10:00:00Z', '${VID_SESSION}'),
      (11, 'yt', 'stream', 'https://youtube.com/watch?v=live1', 'Live stream', '2024-09-02T10:00:00Z', '${LIVE_SESSION}'),
      (12, 'rss', 'article', 'https://example.com/a1', 'Article', '2024-09-03T10:00:00Z', null);
    insert into spans (id, episode_id, ord, text, char_start, char_end, t0, t1, said_at, noise) values
      (100, 10, 0, 'Solana will hit $500.', 0, 21, 0, 5, '2024-09-01T10:00:00Z', 'conversation'),
      (101, 11, 0, 'Live stream text.', 0, 17, 0, 5, '2024-09-02T10:00:00Z', 'conversation');

    -- Extraction calls on video subjects: noise (0.10) + arguments (0.50) + review (0.20) = 0.80
    -- Non-video calls (9.99 article arguments, 8.88 live noise, 7.77 live arguments, 6.66 live review) must not count.
    -- Verdict calls: 0.30 + 0.15 = 0.45, reported separately.
    insert into llm_calls (id, step, prompt_version, model, input, subject_kind, subject_id, output, usage) values
      (201, 'noise', 'v1', 'haiku', '', 'span', '100', '{}', '{"cost_usd": 0.10}'),
      (202, 'arguments', 'video-v1', 'sonnet', '', 'window', '10:0', '{}', '{"cost_usd": 0.50}'),
      (203, 'review', 'v3', 'sonnet', '', 'call', '202',
       '{"reviews":[
         {"key":"c1","grounded":true,"faithful":true,"entities":true,"target":true,"no_outlet":true,"prediction":true,"speaker":true,"kind":true,"note":""},
         {"key":"c2","grounded":true,"faithful":false,"entities":true,"target":true,"no_outlet":true,"prediction":true,"speaker":false,"kind":true,"note":"bad"}
       ]}',
       '{"cost_usd": 0.20}'),
      (204, 'arguments', 'v5', 'sonnet', '', 'episode', '12', '{}', '{"cost_usd": 9.99}'),
      (205, 'noise', 'v1', 'haiku', '', 'span', '101', '{}', '{"cost_usd": 8.88}'),
      (206, 'arguments', 'stream-v4', 'sonnet', '', 'window', '11:0', '{}', '{"cost_usd": 7.77}'),
      (207, 'review', 'v3', 'sonnet', '', 'call', '206', '{}', '{"cost_usd": 6.66}'),
      (208, 'verdict', 'v1', 'sonnet', '', 'claim', '301', '{}', '{"cost_usd": 0.30}'),
      (209, 'verdict', 'v1', 'sonnet', '', 'claim', '302', '{}', '{"cost_usd": 0.15}');

    insert into claims (id, statement, stance, certainty, prediction, target_time, first_said_at, status, call_id, kind, draft_key) values
      (301, 'SOL hits $500', null, 'likely', '{"type":"price","asset":"cg:solana","threshold":{"direction":"up","value":500,"unit":"usd"},"target_time":"2025-12-31"}', '2025-12-31', '2024-09-01T10:00:00Z', 'live', 202, 'prediction', 'c1'),
      (302, 'Solana has low fees', null, 'certain', null, null, '2024-09-01T10:00:00Z', 'live', 202, 'fact', 'c2'),
      (303, 'Solana UX is great', null, 'likely', null, null, '2024-09-01T10:00:00Z', 'live', 202, 'opinion', 'c3'),
      (304, 'Retracted claim', null, 'likely', null, null, '2024-09-01T10:00:00Z', 'retracted', 202, 'opinion', 'c4');

    -- c1 has a verified primary speaker; c2 has reported attribution only; c3 has no speaker.
    insert into edges (src_kind, src_id, rel, dst_kind, dst_id, meta) values
      ('claim', '301', 'evidenced_by', 'span', '100', '{"quote":"Solana will hit $500","attribution":"primary","speaker_id":"p:greg","speaker_source":"title"}'),
      ('entity', 'p:greg', 'voices', 'claim', '301', '{}'),
      ('claim', '302', 'evidenced_by', 'span', '100', '{"quote":"Solana will hit $500","attribution":"reported","speaker_id":"p:greg","speaker_source":"title"}'),
      ('entity', 'p:greg', 'voices', 'claim', '302', '{}'),
      ('claim', '303', 'evidenced_by', 'span', '100', '{"quote":"Solana will hit $500","attribution":"primary","speaker_id":null,"speaker_source":null}'),
      -- What a merge copies onto 303 from a claim Greg spoke: it must not give 303 a known speaker.
      ('claim', '303', 'evidenced_by', 'span', '101', '{"merged_from":"999","quote":"Live stream text","attribution":"primary","speaker_id":"p:greg","speaker_source":"title"}'),
      ('entity', 'p:greg', 'voices', 'claim', '303', '{"merged_from":"999"}');

    -- Verdict spread uses the latest verdict per claim (301 overridden from unresolved -> true; 302 false).
    insert into claim_verdicts (claim_id, verdict, method, reason, checked_at) values
      (301, 'unresolved', 'agent', 'earlier', '2025-01-01T00:00:00Z'),
      (301, 'true', 'human', 'confirmed', '2025-01-02T00:00:00Z'),
      (302, 'false', 'price', 'missed', '2025-01-02T00:00:00Z');
  `);

  const r = await videosReport(db);
  assert.deepEqual(r.videosByStatus, { blocked: 1, fetched: 1, no_captions: 1, pending: 1 });
  assert.equal(r.fetchedHours, 2);
  assert.equal(r.claims, 3);
  assert.deepEqual(r.claimsByKind, { fact: 1, opinion: 1, prediction: 1 });
  assert.deepEqual(r.claimsPerHourByKind, { fact: 0.5, opinion: 0.5, prediction: 0.5 });
  assert.equal(r.reviewedClaims, 2);
  assert.equal(r.reviewPassRate, 0.5);
  assert.equal(r.reviewPassByCriterion.grounded, 1);
  assert.equal(r.reviewPassByCriterion.faithful, 0.5);
  assert.equal(r.reviewPassByCriterion.speaker, 0.5);
  assert.equal(r.reviewPassByCriterion.kind, 1);
  assert.equal(r.knownSpeakerClaims, 1);
  assert.ok(Math.abs((r.knownSpeakerShare ?? 0) - 1 / 3) < 1e-9);
  assert.ok(Math.abs(r.extractionCostUsd - 0.80) < 1e-9, `expected 0.80, got ${r.extractionCostUsd}`);
  assert.deepEqual(r.extractionCostByStep, { noise: 0.1, arguments: 0.5, review: 0.2 });
  assert.ok(Math.abs((r.extractionCostPerHour ?? 0) - 0.40) < 1e-9, `expected 0.40/h, got ${r.extractionCostPerHour}`);
  assert.ok(Math.abs(r.verdictCostUsd - 0.45) < 1e-9, `expected 0.45, got ${r.verdictCostUsd}`);
  assert.deepEqual(r.verdicts, { true: 1, false: 1, unresolved: 0 });

  const text = formatVideosReport(r);
  assert.match(text, /hours fetched: 2\.00 h/);
  assert.match(text, /extraction cost: \$0\.8000 \(\$0\.4000\/h\)/);
  assert.match(text, /verdict cost: \$0\.4500/);
  assert.match(text, /verdicts: true 1, false 1, unresolved 0/);
}));

test('videosReport handles an empty database cleanly', () => withSchema('vf_report_empty', async (db) => {
  const r = await videosReport(db);
  assert.deepEqual(r.videosByStatus, {});
  assert.equal(r.fetchedHours, 0);
  assert.equal(r.claims, 0);
  assert.equal(r.extractionCostUsd, 0);
  assert.equal(r.extractionCostPerHour, null);
  assert.equal(r.verdictCostUsd, 0);
  assert.deepEqual(r.verdicts, { true: 0, false: 0, unresolved: 0 });
  assert.match(formatVideosReport(r), /hours fetched: 0\.00 h/);
}));
