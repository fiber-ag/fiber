import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makePool, type Db } from './db/pool.ts';
import { debatesOnce } from './pipeline/debate.ts';
import { migrate } from './db/migrate.ts';
import { seed } from './registry.ts';
import { pollForever, pollOnce } from './poll.ts';
import { extractForever, extractOnce, type Summary } from './extract.ts';
import { loadPrompt } from './prompt.ts';
import { pct, score } from './score.ts';
import { serveSpeech, setSpeech, speechList, stopStream, streamStatus } from './speech.ts';
import { evalCommand } from './eval.ts';
import { findAvatars } from './avatar.ts';
import { enrich } from './enrich.ts';
import { embedMissing } from './embed.ts';
import { backfillTreasury } from './treasury.ts';
import { backfillSpeakerLabels, sessionSpeakers } from './speakers.ts';
import { classifyOnce } from './classify.ts';
import { fetchImages } from './images.ts';
import { resolveOnce, undoMerge } from './pipeline/resolve.ts';
import { storyStageLines, storyStagesOnce } from './pipeline/story-stages.ts';
import { argueArticlesOnce, argueVideosOnce, gateStageOnce, pipelineOnce } from './pipeline/run.ts';
import { addAlias, retractAlias, retractSpeaker } from './identity.ts';
import { assignSpeakers } from './pipeline/speaker.ts';
import { matchVoices, storeVoiceprints } from './pipeline/voiceprints.ts';
import { reviewOnce } from './pipeline/review.ts';
import { cleanOnce, decideProposal } from './pipeline/clean.ts';
import { markNoise, markReextract, mergeClaims, reassignSpan, renameEntity, retractEdge, undoRevision, type NoiseLabel } from './edits.ts';
import { seedArgumentsSet, STAGE_EVALS } from './pipeline/evals.ts';
import { importPhotos, setProfile } from './profile.ts';
import { addLesson, consolidateLessons, isIneffective, listLessons, mineLessons, parseScope, scopeLabel, scoreLessons, setLessonStatus, type Lesson } from './pipeline/memory.ts';
import { allTools, coingeckoProTools, coingeckoTools, serveMcpStdio, webTools, wikiTools } from './tools/index.ts';
import { shadowsSettled } from './agent.ts';
import { costReport, type CostRow } from './cost-report.ts';
import { discoverOnce } from './topics/discover.ts';
import { listTopics, retractTopic } from './topics/retract.ts';

const C: Record<string, string> = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', asset: '\x1b[33m', person: '\x1b[35m', org: '\x1b[36m',
  red: '\x1b[31m', green: '\x1b[32m', major: '\x1b[1;41;97m',
};

type Row = {
  id: string;
  source_id: string;
  title: string;
  triage: 'in' | 'out';
  at: Date;
  ingested_at: string;
  mentions: { name: string; type: 'asset' | 'person' | 'org' }[];
};

const ROW_SQL = `
  select i.id, i.source_id, i.title, i.triage, coalesce(i.published_at, i.ingested_at) as at, i.ingested_at::text,
         coalesce(json_agg(json_build_object('name', e.name, 'type', e.type) order by e.type, e.name)
                  filter (where e.id is not null), '[]') as mentions
  from items i
  left join item_mentions m on m.item_id = i.id
  left join entities e on e.id = m.entity_id`;

function line(r: Row): string {
  const time = r.at.toTimeString().slice(0, 5);
  const source = r.source_id.padEnd(14);
  if (r.triage === 'out') return `${C.dim}${time} ${source} ${r.title}${C.reset}`;
  const names = r.mentions.map((m) => `${C[m.type]}${m.name}${C.reset}`).join(' ');
  return `${time} ${source} ${r.title}  ${names}`;
}

async function tailItems(db: Db, all: boolean) {
  const filter = all ? '' : `where i.triage = 'in'`;
  const latest: Row[] = (await db.query(`${ROW_SQL} ${filter} group by i.id order by at desc limit 30`)).rows;
  for (const r of latest.reverse()) console.log(line(r));
  // Cursor stays text: a JS Date would drop Postgres microseconds and re-print the last batch.
  let cursor: { at: string; id: string } = (await db.query(
    'select ingested_at::text as at, id from items order by ingested_at desc, id desc limit 1',
  )).rows[0] ?? { at: 'epoch', id: '' };
  for (;;) {
    await new Promise((r) => setTimeout(r, 5_000));
    const fresh: Row[] = (await db.query(
      `${ROW_SQL} where (i.ingested_at, i.id) > ($1::timestamptz, $2) ${all ? '' : `and i.triage = 'in'`}
       group by i.id order by i.ingested_at, i.id`,
      [cursor.at, cursor.id],
    )).rows;
    for (const r of fresh) console.log(line(r));
    if (fresh.length) cursor = { at: fresh.at(-1)!.ingested_at, id: fresh.at(-1)!.id };
  }
}

type SignalRow = {
  id: string;
  status: 'ok' | 'unverified' | 'duplicate';
  kind: string;
  polarity: 'bullish' | 'bearish' | 'neutral' | 'none';
  major: boolean;
  statement: string;
  source_id: string;
  at: Date;
  speaker: string | null;
  attribution: 'primary' | 'reported' | null;
  entities: { name: string; type: 'asset' | 'person' | 'org' }[];
};

const SIGNAL_SQL = `
  select s.id, s.status, s.kind, s.polarity, s.major, s.statement, i.source_id,
         coalesce(i.published_at, i.ingested_at) as at, coalesce(ss.name, sp.name, s.speaker_label) as speaker, s.attribution,
         (select json_agg(json_build_object('name', e.name, 'type', e.type) order by se.role desc, e.name)
          from signal_entities se join entities e on e.id = se.entity_id where se.signal_id = s.id) as entities
  from signals s
  join items i on i.id = s.item_id
  left join llm_calls c on c.id = s.call_id
  left join entities sp on sp.id = s.speaker_entity_id
  left join stream_speakers ss on ss.session_id = i.stream_session_id and ss.label = s.speaker_label
  where (s.call_id is null or c.prompt_version = $1) and ($2 or s.status = 'ok')`;

const ARROW = { bullish: `${C.green}▲${C.reset}`, bearish: `${C.red}▼${C.reset}`, neutral: '•', none: ' ' };

function signalLine(r: SignalRow): string {
  const head = `${r.at.toTimeString().slice(0, 5)} ${r.source_id.padEnd(14)} ${r.kind.padEnd(12)}`;
  const names = (r.entities ?? []).map((e) => e.name).join(', ');
  const speaker = r.speaker ? `  ${r.attribution === 'reported' ? 'reported' : 'said'} by ${r.speaker}` : '';
  if (r.status !== 'ok') return `${C.dim}${head} ${r.status.toUpperCase().padEnd(5)} ${r.statement}  [${names}]${speaker}${C.reset}`;
  const major = r.major ? `${C.major}MAJOR${C.reset}` : '     ';
  const colored = (r.entities ?? []).map((e) => `${C[e.type]}${e.name}${C.reset}`).join(', ');
  return `${head} ${major} ${ARROW[r.polarity]} ${r.statement}  [${colored}]${speaker}`;
}

async function tailSignals(db: Db, all: boolean, version: string) {
  const latest: SignalRow[] = (await db.query(`${SIGNAL_SQL} order by at desc, s.id desc limit 30`, [version, all])).rows;
  for (const r of latest.reverse()) console.log(signalLine(r));
  let cursor: string = (await db.query('select coalesce(max(id), 0) as id from signals')).rows[0].id;
  for (;;) {
    await new Promise((r) => setTimeout(r, 5_000));
    const fresh: SignalRow[] = (await db.query(`${SIGNAL_SQL} and s.id > $3 order by s.id`, [version, all, cursor])).rows;
    for (const r of fresh) console.log(signalLine(r));
    if (fresh.length) cursor = fresh.at(-1)!.id;
  }
}

async function stats(db: Db) {
  const sources = (await db.query(
    `select source_id, count(*)::int as items,
            count(*) filter (where triage = 'in')::int as "in", count(*) filter (where triage = 'out')::int as "out"
     from items group by 1 order by 1`,
  )).rows;
  console.log(`${C.bold}items per source${C.reset}`);
  for (const s of sources) {
    const pct = s.items ? Math.round((100 * s.in) / s.items) : 0;
    console.log(`  ${s.source_id.padEnd(14)} ${String(s.items).padStart(5)}  in ${String(s.in).padStart(4)}  out ${String(s.out).padStart(4)}  (${pct}% in)`);
  }
  const total = sources.reduce((a, s) => ({ in: a.in + s.in, out: a.out + s.out }), { in: 0, out: 0 });
  console.log(`  ${'total'.padEnd(14)} ${String(total.in + total.out).padStart(5)}  in ${String(total.in).padStart(4)}  out ${String(total.out).padStart(4)}`);

  const top = (await db.query(
    `select e.name, e.type, count(*)::int as n
     from item_mentions m join items i on i.id = m.item_id join entities e on e.id = m.entity_id
     where coalesce(i.published_at, i.ingested_at) > now() - interval '24 hours'
     group by e.id order by n desc, e.name limit 15`,
  )).rows;
  console.log(`${C.bold}top entities, last 24h${C.reset}`);
  for (const t of top) console.log(`  ${String(t.n).padStart(4)}  ${C[t.type]}${t.name}${C.reset}`);
}

const LABEL_KEYS: Record<string, { show: boolean; major: boolean; duplicate: boolean }> = {
  y: { show: true, major: false, duplicate: false },
  n: { show: false, major: false, duplicate: false },
  m: { show: true, major: true, duplicate: false },
  d: { show: false, major: false, duplicate: true },
};

function keypress(): Promise<string> {
  return new Promise((resolve) => process.stdin.once('data', (d) => resolve(String(d))));
}

async function label(db: Db, version: string) {
  if (!process.stdin.isTTY) throw new Error('fiber label needs an interactive terminal');
  const skipped: string[] = [];
  let labelled = 0;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  try {
    for (;;) {
      const { rows } = await db.query(
        `select s.id, s.statement, s.quote, i.title, i.url, i.source_id, count(*) over ()::int as remaining
         from signals s
         join items i on i.id = s.item_id
         join llm_calls c on c.id = s.call_id
         left join labels l on l.signal_id = s.id
         where l.signal_id is null and s.status = 'ok' and c.prompt_version = $1 and not (s.id = any($2::bigint[]))
         order by coalesce(i.published_at, i.ingested_at) desc, s.id desc
         limit 1`,
        [version, skipped],
      );
      const s = rows[0];
      if (!s) {
        console.log(`nothing left to label (${labelled} labelled this session)`);
        return;
      }
      console.log(`\n${C.dim}${s.remaining} left, ${version}, signal ${s.id}${C.reset}`);
      console.log(`${C.bold}${s.statement}${C.reset}`);
      console.log(`  quote: "${s.quote}"`);
      console.log(`  ${s.source_id}: ${s.title}`);
      console.log(`  ${C.dim}${s.url}${C.reset}`);
      process.stdout.write(`${C.dim}[y] show  [n] hide  [m] show + major  [d] duplicate  [s] skip  [q] quit${C.reset} `);
      let key = await keypress();
      while (!LABEL_KEYS[key] && !['s', 'q', '\u0003'].includes(key)) key = await keypress();
      console.log(key === '\u0003' ? 'q' : key);
      if (key === 'q' || key === '\u0003') return;
      if (key === 's') {
        skipped.push(s.id);
        continue;
      }
      const l = LABEL_KEYS[key];
      await db.query(`insert into labels (signal_id, show, major, duplicate) values ($1, $2, $3, $4)`, [s.id, l.show, l.major, l.duplicate]);
      labelled++;
    }
  } finally {
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }
}

async function scoreReport(db: Db) {
  const calls = (await db.query(
    `select c.prompt_version as version, count(*)::int as calls, count(c.error)::int as errors,
            round(avg(c.duration_ms) filter (where c.error is null))::int as mean_ms,
            (select count(*) from signals s join llm_calls x on x.id = s.call_id where x.prompt_version = c.prompt_version and s.status = 'ok')::int as ok,
            (select count(*) from signals s join llm_calls x on x.id = s.call_id where x.prompt_version = c.prompt_version and s.status = 'unverified')::int as unverified,
            (select count(*) from signals s join llm_calls x on x.id = s.call_id where x.prompt_version = c.prompt_version and s.status = 'duplicate')::int as duplicate
     from llm_calls c where c.step = 'extract' group by 1 order by 1`,
  )).rows;
  const labelled = (await db.query(
    `select c.prompt_version as version, s.major, l.show, l.major as label_major, l.duplicate
     from labels l join signals s on s.id = l.signal_id join llm_calls c on c.id = s.call_id`,
  )).rows;
  for (const v of calls) {
    const all = v.ok + v.unverified + v.duplicate;
    const sc = score(labelled.filter((l) => l.version === v.version));
    console.log(`${C.bold}${v.version}${C.reset}: ${v.calls} calls, ${v.errors} errors, mean ${v.mean_ms ?? '-'} ms`);
    console.log(`  signals         ${all}: ok ${pct({ n: v.ok, of: all })}, unverified ${pct({ n: v.unverified, of: all })}, duplicate ${pct({ n: v.duplicate, of: all })}`);
    console.log(`  labelled        ${sc.precision.of} of ${v.ok} ok`);
    console.log(`  precision       ${pct(sc.precision)}`);
    console.log(`  major precision ${pct(sc.majorPrecision)}`);
    console.log(`  major recall    ${pct(sc.majorRecall)}`);
    console.log(`  duplicate rate  ${pct(sc.duplicateRate)}`);
  }
}

async function speakers(db: Db, args: string[]) {
  if (args[0] === 'backfill') {
    const r = await backfillSpeakerLabels(db);
    console.log(`speaker labels: ${r.labelled} of ${r.scanned} stream signals labelled`);
    return;
  }
  const id: string | undefined = args.find((a) => !a.startsWith('--'))
    ?? (await db.query('select id from stream_sessions order by created_at desc limit 1')).rows[0]?.id;
  if (!id) throw new Error('no stream sessions');
  const labels: string[] = (await db.query(
    `select speaker from stream_segments where session_id = $1 and speaker is not null
     group by speaker order by length(speaker), speaker`,
    [id],
  )).rows.map((r) => r.speaker);
  const named = await sessionSpeakers(db, id);
  console.log(`${C.bold}session ${id}${C.reset}: ${named.length} of ${labels.length} labels named`);
  for (const label of labels) {
    const s = named.find((n) => n.label === label);
    if (!s) console.log(`  ${label.padEnd(4)} ${C.dim}unnamed${C.reset}`);
    else console.log(`  ${label.padEnd(4)} ${C.bold}${s.name}${C.reset}${s.role ? `, ${s.role}` : ''}${s.entity_id ? `  ${C.person}${s.entity_id}${C.reset}` : ''}\n       ${C.dim}"${s.evidence}"${C.reset}`);
  }
}

function report(s: Summary) {
  const mean = s.calls - s.errors ? Math.round(s.duration_ms / (s.calls - s.errors)) : 0;
  console.log(`${C.bold}extract ${s.version}${C.reset}: ${s.calls} calls, ${s.errors} errors, mean ${mean} ms`);
  console.log(`  signals: ${s.statuses.ok} ok, ${s.statuses.unverified} unverified, ${s.statuses.duplicate} duplicate`);
  console.log(`  usage: ${Object.entries(s.usage).map(([k, v]) => `${k} ${k === 'cost_usd' ? v.toFixed(4) : v}`).join(', ')}`);
  console.log(`  screened: ${s.repeats} repeat stories skipped, gate ${s.gate.yes} yes / ${s.gate.no} no (${s.gate.errors} errors), gate cost_usd ${s.gate.cost_usd.toFixed(4)}`);
}

async function cost(db: Db, from: Date, to: Date) {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new Error('usage: fiber cost [--hours N | --from ISO [--to ISO]]');
  const r = await costReport(db, { from, to });
  const [x] = (await db.query(
    `select (select count(*) from signals where status = 'ok' and created_at >= $1 and created_at < $2)::int as ok,
            (select count(*) from signals where status = 'ok' and major and created_at >= $1 and created_at < $2)::int as major,
            (select count(*) from llm_calls where step = 'gate' and created_at >= $1 and created_at < $2 and output->>'extract' = 'true')::int as gate_yes,
            (select count(*) from llm_calls where step = 'gate' and created_at >= $1 and created_at < $2 and output->>'extract' = 'false')::int as gate_no,
            (select count(*) from items where story_of is not null and ingested_at >= $1 and ingested_at < $2)::int as repeats,
            (select count(*) from items where triage = 'in' and ingested_at >= $1 and ingested_at < $2)::int as triaged_in`,
    [from, to],
  )).rows;
  console.log(`${C.bold}llm cost, ${from.toISOString().slice(0, 16)}Z to ${to.toISOString().slice(0, 16)}Z${C.reset}`);
  // Cache reads bill at a tenth of fresh input and cache writes at 1.25x, so they are shown apart.
  const cols = ['fresh', 'cache_write', 'cache_read', 'output'] as const;
  const table = (rows: CostRow[]) => {
    console.log(`  step         model                 calls  errors       cost  ${['fresh in', 'cache write', 'cache read', 'output'].map((h) => h.padStart(11)).join(' ')}  per call in/out`);
    for (const r of rows) {
      const perCall = `${Math.round((r.fresh + r.cache_write + r.cache_read) / r.calls)}/${Math.round(r.output / r.calls)}`;
      console.log(`  ${r.step.padEnd(12)} ${r.model.padEnd(21)} ${String(r.calls).padStart(5)}  ${String(r.errors).padStart(6)}  $${r.cost.toFixed(3).padStart(8)}  ${cols.map((c) => String(r[c]).padStart(11)).join(' ')}  ${perCall}`);
    }
  };
  table(r.rows);
  const fmt = (v: number | null, d: number) => (v === null ? '-' : v.toFixed(d));
  console.log(`  total $${r.total.toFixed(3)} | items ${r.items} | claims ${r.claims} | $/item ${fmt(r.per_item, 4)} | $/claim ${fmt(r.per_claim, 4)} | calls/claim ${fmt(r.calls_per_claim, 2)}`);
  if (r.shadow.length) {
    console.log(`${C.bold}shadow calls (model trials, not in the total)${C.reset}`);
    table(r.shadow);
  }
  console.log(`  ${x.triaged_in} items triaged in, ${x.repeats} repeat stories skipped, gate ${x.gate_yes} yes / ${x.gate_no} no`);
  console.log(`  ${x.ok} ok signals (${x.major} major), ${x.ok ? `$${(r.total / x.ok).toFixed(4)}` : '-'} per ok signal`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const LESSONS_USAGE = 'usage: fiber lessons <list [--agent A] [--status active|retired|promoted] | add --agent A --scope global|source:ID|entity:ID|episode:ID --body TEXT | retire ID --reason TEXT | promote ID --to TEXT | mine | score | consolidate entity:ID [--agent A] [--apply]>';

async function lessons(db: Db, [sub, ...rest]: string[]): Promise<void> {
  switch (sub) {
    case 'list': {
      const rows = await listLessons(db, { agent: flag(rest, '--agent'), status: flag(rest, '--status') as Lesson['status'] | undefined });
      for (const l of rows) {
        const record = `${l.repeated}/${l.shown}`.padStart(6);
        console.log(`${l.id.padStart(5)} ${l.status.padEnd(8)} ${l.agent_id.padEnd(9)} ${scopeLabel(l.scope_kind, l.scope_id).padEnd(24)} ${record}${isIneffective(l) ? ' ineffective' : ''} ${l.body}${l.reason ? `  [${l.reason}]` : ''}`);
      }
      console.log(`${rows.length} lessons (repeated/shown: reviewed calls that had the lesson and still made its mistake)`);
      return;
    }
    case 'add': {
      const [agent, scope, body] = [flag(rest, '--agent'), flag(rest, '--scope'), flag(rest, '--body')];
      if (!agent || !scope || !body) throw new Error(LESSONS_USAGE);
      console.log(`lesson ${await addLesson(db, { agent, scope: parseScope(scope), body })} added`);
      return;
    }
    case 'mine': {
      const r = await mineLessons(db);
      console.log(`${r.created} lessons created, ${r.skipped} skipped (eval set)`);
      return;
    }
    case 'score': {
      console.log(`${await scoreLessons(db)} lessons shown to reviewed calls`);
      const bad = (await listLessons(db, { status: 'active' })).filter(isIneffective);
      for (const l of bad) console.log(`ineffective ${l.id}: ${l.repeated}/${l.shown} ${l.body}`);
      return;
    }
    case 'consolidate': {
      const scope = parseScope(rest[0] ?? '');
      if (scope.kind !== 'entity') throw new Error(LESSONS_USAGE);
      const r = await consolidateLessons(db, { agent: flag(rest, '--agent') ?? 'arguments', entity: scope.id!, apply: rest.includes('--apply') });
      console.log(`lessons ${r.sources.join(', ')} -> draft (call ${r.callId}):\n${r.draft}`);
      console.log(r.applied ? `filed as lesson ${r.applied}; sources retired` : 'nothing changed: re-run with --apply to file this draft and retire the sources');
      return;
    }
    case 'retire':
    case 'promote': {
      const reason = flag(rest, sub === 'retire' ? '--reason' : '--to');
      if (!rest[0] || !reason) throw new Error(LESSONS_USAGE);
      if (await setLessonStatus(db, rest[0], sub === 'retire' ? 'retired' : 'promoted', reason)) console.log(`lesson ${rest[0]} ${sub === 'retire' ? 'retired' : 'promoted'}`);
      else {
        console.log(`lesson ${rest[0]} is not active`);
        process.exitCode = 1;
      }
      return;
    }
    default:
      throw new Error(LESSONS_USAGE);
  }
}

// Arguments that are not a --flag or a flag's value.
function positional(args: string[]): string[] {
  return args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
}

function human(args: string[]) {
  const reason = flag(args, '--reason');
  if (!reason) throw new Error('--reason is required: every edit is a revision that says why');
  const who = spawnSync('git', ['config', 'user.name'], { encoding: 'utf8' }).stdout?.trim();
  return { actor: who ? `human:${who}` : 'human', reason };
}

const CLEAN_USAGE = 'usage: fiber clean [--limit N] [--prompt vN] | clean pending | clean <approve | reject> ID --reason TEXT';
const EDIT_USAGE = 'usage: fiber edit <merge CLAIM CLAIM | retract-edge EDGE | rename ENTITY NAME | span-speaker SPAN PERSON|none | noise SPAN LABEL | reextract CLAIM> --reason TEXT';

const reextractLine = (r: { subjects: number; calls: number; errors: number; retracted: number; filed: number }) =>
  `reextract: ${r.subjects} subjects, ${r.calls} calls (${r.errors} errors), ${r.retracted} flagged claims retracted, ${r.filed} filed`;

async function clean(db: Db, args: string[]) {
  const [sub, id] = positional(args);
  if (sub === undefined) {
    const s = await cleanOnce(db, { limit: flag(args, '--limit') ? Number(flag(args, '--limit')) : undefined, version: flag(args, '--prompt') });
    console.log(`${C.bold}clean${C.reset}: ${s.cases} cases, ${s.calls} calls, ${s.proposed} proposed, ${s.applied} applied, ${s.pending} pending, ${s.dropped} dropped, ${s.errors} errors, cost_usd ${s.cost_usd.toFixed(4)}`);
    console.log(`  ${reextractLine(s.reextract)}`);
  } else if (sub === 'pending') {
    const rows = (await db.query(`select id, edit, args, reason, created_at from proposals where status = 'pending' order by id`)).rows;
    for (const r of rows) console.log(`${String(r.id).padStart(5)} ${r.edit.padEnd(22)} ${JSON.stringify(Object.fromEntries(Object.entries(r.args).filter(([, v]) => v !== null)))}  ${C.dim}${r.reason}${C.reset}`);
    console.log(`${rows.length} pending`);
  } else if ((sub === 'approve' || sub === 'reject') && id) {
    const r = await decideProposal(db, id, sub, human(args));
    console.log(`proposal ${id}: ${r.status}${r.reasons.length ? ` (${r.reasons.join('; ')})` : ''}`);
  } else throw new Error(CLEAN_USAGE);
}

async function edit(db: Db, args: string[]) {
  const [sub, x, y] = positional(args);
  const a = human(args);
  const r = sub === 'merge' && x && y ? await mergeClaims(db, x, y, a)
    : sub === 'retract-edge' && x ? await retractEdge(db, x, a)
    : sub === 'rename' && x && y ? await renameEntity(db, x, y, a)
    : sub === 'span-speaker' && x && y ? await reassignSpan(db, x, y === 'none' ? null : y, a)
    : sub === 'noise' && x && y ? await markNoise(db, x, y as NoiseLabel, a)
    : sub === 'reextract' && x ? await markReextract(db, x, a)
    : null;
  if (!r) throw new Error(EDIT_USAGE);
  console.log(`${sub}: revision ${r.revisionId}`);
}

async function revisions(db: Db, args: string[]) {
  const rows = (await db.query(
    `select id, created_at, actor, edit, target_table, target_id, reason, undone_at from revisions
     where $1::text is null or actor = $1 or actor like $1 || ':%' order by id desc limit $2`,
    [flag(args, '--actor') ?? null, Number(flag(args, '--limit') ?? 30)])).rows;
  for (const r of rows) {
    const line = `${String(r.id).padStart(5)} ${r.created_at.toISOString().slice(0, 16)} ${r.actor.padEnd(18)} ${r.edit.padEnd(16)} ${r.target_table}:${r.target_id}  ${r.reason}`;
    console.log(r.undone_at ? `${C.dim}${line}  (undone)${C.reset}` : line);
  }
}

const ALIAS_USAGE = 'usage: fiber alias <add FROM TO --reason TEXT [--name NAME] | retract FROM --reason TEXT | list>';
const SPEAKER_USAGE = 'usage: fiber speaker retract SESSION LABEL --reason TEXT [--to PERSON]';
const TOPICS_USAGE = 'usage: fiber topics <discover | list | retract ID --reason TEXT>';
const X_USAGE = 'usage: fiber x <report [--days N] | crowd <list | add @HANDLE --reason TEXT | remove @HANDLE --reason TEXT>>';

const [cmd, ...args] = process.argv.slice(2);
const db = makePool();
try {
  switch (cmd) {
    case 'migrate': {
      const applied = await migrate(db);
      console.log(applied.length ? `applied ${applied.join(', ')}` : 'up to date');
      break;
    }
    case 'seed': {
      const n = await seed(db);
      console.log(`registry: ${n.entities} entities, ${n.aliases} aliases`);
      break;
    }
    case 'embed': {
      console.log(`embedded ${await embedMissing(db)} claims`);
      break;
    }
    case 'enrich': {
      const ids = args.filter((a) => !a.startsWith('--'));
      const r = await enrich(db, { all: args.includes('--all'), force: args.includes('--force'), ids });
      console.log(`profiles: ${r.found.length} found, ${r.missed.length} not found, ${r.failed.length} failed of ${r.targets}`);
      if (r.missed.length) console.log(`${C.dim}not found: ${r.missed.join(', ')}${C.reset}`);
      for (const f of r.failed) console.log(`${C.red}failed ${f}${C.reset}`);
      break;
    }
    case 'avatars': {
      const ids = args.filter((a, i) => !a.startsWith('--') && !['--limit', '--concurrency'].includes(args[i - 1]));
      const results = await findAvatars(db, {
        ids, limit: flag(args, '--limit') ? Number(flag(args, '--limit')) : undefined,
        concurrency: flag(args, '--concurrency') ? Number(flag(args, '--concurrency')) : 2,
        force: args.includes('--force'), dryRun: args.includes('--dry-run'),
      });
      for (const r of results) console.log(`${r.entityId}: ${r.kind === 'done' ? r.value.kind : r.kind}`);
      break;
    }
    case 'images': {
      const n = Number(args[args.indexOf('--limit') + 1]);
      const r = await fetchImages(db, args.includes('--limit') && n > 0 ? n : 200);
      console.log(`images: ${r.found} found, ${r.none} none, ${r.retry} to retry, of ${r.checked} checked`);
      break;
    }
    case 'poll':
      await (args.includes('--once') ? pollOnce(db, Date.now, { awaitX: true }) : pollForever(db));
      break;
    case 'extract': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const version = flag(args, '--prompt');
      const source = flag(args, '--source') ?? null;
      if (args.includes('--once')) report(await extractOnce(db, { limit, version, source }));
      else await extractForever(db, { limit, version });
      break;
    }
    case 'classify': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const version = flag(args, '--prompt');
      const source = flag(args, '--source') ?? null;
      const backfill = args.includes('--backfill');
      const s = await classifyOnce(db, { backfill, source, limit, version });
      const mean = s.classified ? Math.round(s.duration_ms / s.classified) : 0;
      console.log(`${C.bold}classify ${s.version}${C.reset}: ${s.classified}/${s.signals} classified, ${s.tags} tags (${s.empty} empty), ${s.errors} errors, mean ${mean} ms, cost_usd ${s.cost_usd.toFixed(4)}`);
      break;
    }
    case 'pipeline': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      // Articles older than this many days are skipped; --max-age-days 0 argues everything.
      const maxAgeDays = Number(flag(args, '--max-age-days') ?? 7) || null;
      const concurrency = Number(flag(args, '--concurrency') ?? 1) || 1;
      const gateConcurrency = Number(flag(args, '--gate-concurrency') ?? concurrency) || concurrency;
      const version = flag(args, '--prompt');
      // Resolve scores only pairs with a claim newer than `since`; an hourly full sweep catches the rest (a retried error,
      // an entity edge added to an old claim, a merge or link undone).
      let since: string | null = null;
      let sweptAt = 0;
      do {
        let full = false;
        try {
          const s = await pipelineOnce(db, { limit, version, maxAgeDays, concurrency, gateConcurrency, streams: args.includes('--streams') ? 'only' : true, ...(args.includes('--no-context') ? { context: false } : args.includes('--context') ? { context: true } : {}) });
          console.log(`${C.bold}pipeline${C.reset}: ${s.episodes} episodes, ${s.calls} calls, ${s.filed} filed, ${s.dropped} dropped, ${s.errors} errors, cost_usd ${s.cost_usd.toFixed(4)}`);
          const st = s.streams;
          if (st) {
            console.log(`  streams: ${st.spans} spans, noise ${st.noise.labelled} labelled in ${st.noise.calls} calls (${st.noise.errors} errors, ${st.noise.dropped} dropped), `
              + `voices ${st.voices.matched} matched by voiceprint, ${st.voices.stored} voiceprints stored, `
              + `${st.assigned} turns attributed, ${st.windows} windows`);
          }
          if (s.reextract) console.log(`  ${reextractLine(s.reextract)}`);
          // A pass that used its whole limit left a backlog: start the next one without the pause.
          full = limit !== null && s.calls >= limit;
          const sweep = Date.now() - sweptAt > 3_600_000;
          const r = await resolveOnce(db, { limit, concurrency, since: sweep ? null : since });
          // A pass that hit its limit left older pairs pending: keep the watermark until one drains.
          if (limit === null || r.pairs < limit) {
            since = r.newest;
            if (sweep) sweptAt = Date.now();
          }
          console.log(`${C.bold}resolve${C.reset}: ${r.pairs} pairs, ${r.merged} merged, ${r.re_reports} re-reports, ${r.refers} refers (${r.events} new events), ${r.dropped} dropped, ${r.errors} errors, cost_usd ${r.cost_usd.toFixed(4)}`);
          // After resolve, so merged duplicates are not embedded. A failure here (model download) must not stop the pass.
          await embedMissing(db).then((n) => n && console.log(`${C.bold}embed${C.reset}: ${n} claims`), (err) => console.error(`embed: ${(err as Error).message}`));
          for (const line of storyStageLines(await storyStagesOnce(db, { limit, holdForArguments: { maxAgeDays, ...(version ? { version } : {}) } }), C.bold, C.reset)) console.log(line);
        } catch (err) {
          if (args.includes('--once')) throw err;
          console.error(`pipeline: ${(err as Error).message}`);
        }
        if (!args.includes('--once') && !full) await new Promise((r) => setTimeout(r, 30_000));
      } while (!args.includes('--once'));
      break;
    }
    case 'gate': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const maxAgeDays = Number(flag(args, '--max-age-days') ?? 7) || null;
      const concurrency = Number(flag(args, '--concurrency') ?? 6) || 6;
      do {
        try {
          console.log('worker gate started');
          const s = await gateStageOnce(db, { limit, maxAgeDays, concurrency });
          console.log(`${C.bold}gate${C.reset}: ${s.episodes} episodes, cost_usd ${s.cost_usd.toFixed(4)}`);
        } catch (err) {
          if (args.includes('--once')) throw err;
          console.error(`gate: ${(err as Error).message}`);
        }
        if (!args.includes('--once')) await new Promise((r) => setTimeout(r, 15_000));
      } while (!args.includes('--once'));
      break;
    }
    case 'argue': {
      const [scope] = positional(args);
      if (scope !== 'articles' && scope !== 'videos') throw new Error('usage: fiber argue <articles | videos> [--once] [--limit N] [--max-age-days N] [--concurrency N] [--prompt vN] [--context | --no-context]');
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const maxAgeDays = Number(flag(args, '--max-age-days') ?? 7) || null;
      const concurrency = Number(flag(args, '--concurrency') ?? 4) || 4;
      const version = flag(args, '--prompt');
      const ctxOpt = args.includes('--no-context') ? { context: false } : args.includes('--context') ? { context: true } : {};
      const sleepMs = scope === 'videos' ? 10_000 : 15_000;
      do {
        let full = false;
        try {
          console.log(`worker ${scope} started`);
          const s = scope === 'articles'
            ? await argueArticlesOnce(db, { limit, version, maxAgeDays, concurrency, ...ctxOpt })
            : await argueVideosOnce(db, { limit, concurrency, ...ctxOpt });
          console.log(`${C.bold}${scope}${C.reset}: ${s.episodes} episodes, ${s.calls} calls, ${s.filed} filed, ${s.dropped} dropped, ${s.errors} errors, cost_usd ${s.cost_usd.toFixed(4)}`);
          const st = s.streams;
          if (st) {
            console.log(`  streams: ${st.spans} spans, noise ${st.noise.labelled} labelled in ${st.noise.calls} calls (${st.noise.errors} errors, ${st.noise.dropped} dropped), `
              + `voices ${st.voices.matched} matched by voiceprint, ${st.voices.stored} voiceprints stored, `
              + `${st.assigned} turns attributed, ${st.windows} windows`);
          }
          if (s.reextract) console.log(`  ${reextractLine(s.reextract)}`);
          full = limit !== null && s.calls >= limit;
        } catch (err) {
          if (args.includes('--once')) throw err;
          console.error(`${scope}: ${(err as Error).message}`);
        }
        if (!args.includes('--once') && !full) await new Promise((r) => setTimeout(r, sleepMs));
      } while (!args.includes('--once'));
      break;
    }
    case 'resolve': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const concurrency = Number(flag(args, '--concurrency') ?? 6) || 6;
      let since: string | null = null;
      let sweptAt = 0;
      do {
        let full = false;
        try {
          console.log('worker resolve started');
          const sweep = Date.now() - sweptAt > 3_600_000;
          const r = await resolveOnce(db, { limit, concurrency, since: sweep ? null : since });
          if (limit === null || r.pairs < limit) {
            since = r.newest;
            if (sweep) sweptAt = Date.now();
          }
          console.log(`${C.bold}resolve${C.reset}: ${r.pairs} pairs, ${r.merged} merged, ${r.re_reports} re-reports, ${r.refers} refers (${r.events} new events), ${r.dropped} dropped, ${r.errors} errors, cost_usd ${r.cost_usd.toFixed(4)}`);
          await embedMissing(db).then((n) => n && console.log(`${C.bold}embed${C.reset}: ${n} claims`), (err) => console.error(`embed: ${(err as Error).message}`));
          full = limit !== null && r.pairs >= limit;
        } catch (err) {
          if (args.includes('--once')) throw err;
          console.error(`resolve: ${(err as Error).message}`);
        }
        if (!args.includes('--once') && !full) await new Promise((r) => setTimeout(r, 15_000));
      } while (!args.includes('--once'));
      break;
    }
    case 'debates': {
      const s = await debatesOnce(db);
      console.log(`debates: ${s.calls} calls, ${s.written} written, ${s.rejected} rejected, cost_usd ${s.cost_usd.toFixed(4)}`);
      break;
    }
    case 'stories': {
      const limit = flag(args, '--limit') ? Number(flag(args, '--limit')) : null;
      const concurrency = Number(flag(args, '--concurrency') ?? 1) || 1;
      const maxAgeDays = Number(flag(args, '--max-age-days') ?? 7) || null;
      const sinceFlag = flag(args, '--since');
      const since = sinceFlag ? new Date(`${sinceFlag}T00:00:00Z`) : undefined;
      if (since && Number.isNaN(since.getTime())) throw new Error('usage: fiber stories [--since YYYY-MM-DD] [--limit N] [--concurrency N] [--max-age-days N] [--once]');
      do {
        try {
          console.log('worker stories started');
          for (const line of storyStageLines(await storyStagesOnce(db, { limit, since, concurrency, skipStaleArgsMaxAgeDays: maxAgeDays }), C.bold, C.reset)) console.log(line);
        } catch (err) {
          if (args.includes('--once')) throw err;
          console.error(`stories: ${(err as Error).message}`);
        }
        if (!args.includes('--once')) await new Promise((r) => setTimeout(r, 30_000));
      } while (!args.includes('--once'));
      break;
    }
    case 'review': {
      const s = await reviewOnce(db, { limit: flag(args, '--limit') ? Number(flag(args, '--limit')) : null, version: flag(args, '--prompt'), subjects: args.includes('--windows') ? 'window' : 'episode', predictionsOnly: args.includes('--predictions-only'), nonPredictionsOnly: args.includes('--non-predictions') });
      console.log(`${C.bold}review${C.reset}: ${s.reviewed} claims reviewed, ${s.calls} calls, ${s.errors} errors, ${s.lessons} lessons created, cost_usd ${s.cost_usd.toFixed(4)}`);
      console.log(`  scores: ${JSON.stringify(s.scores)}`);
      break;
    }
    case 'review-set': {
      const stage = args[0];
      if (stage !== 'arguments' && stage !== 'arguments-video' && stage !== 'arguments-x') {
        throw new Error('usage: fiber review-set <arguments | arguments-video | arguments-x> [--n N]');
      }
      const set = await seedArgumentsSet(db, { stage, n: flag(args, '--n') ? Number(flag(args, '--n')) : undefined });
      const labels = set.examples.flatMap((e) => Object.values(e.labels));
      console.log(`${C.bold}review-set ${stage}${C.reset}: ${set.examples.length} examples, ${set.examples.reduce((a, e) => a + e.reference.claims.length, 0)} reference drafts, `
        + `${labels.length} labels, ${labels.filter((l) => l.by !== 'model').length} checked by a person`);
      break;
    }
    case 'review-eval': {
      const [stage] = args;
      const version = flag(args, '--prompt');
      if (!STAGE_EVALS[stage] || !version) throw new Error(`usage: fiber review-eval <${Object.keys(STAGE_EVALS).join(' | ')}> --prompt vN [--judge vN] [--context [--semantic]]`);
      const r = await STAGE_EVALS[stage](db, { version, judge: flag(args, '--judge'), context: args.includes('--context'), semantic: args.includes('--semantic') || undefined });
      console.log(`${C.bold}review-eval ${stage} ${version}${r.lessons ? '+ctx' : ''}${C.reset}${r.lessons ? ` (${r.lessons.length} lessons in context)` : ''}${r.judge_version ? ` judged by review ${r.judge_version}` : ''}: set ${r.set_hash}, ${r.n} examples, ${r.calls} new calls, cost_usd ${r.cost_usd.toFixed(4)}`);
      if (stage === 'review' && !r.scores.labeled) console.log('  no labels checked by a person yet: set `by` to your name in eval/sets/arguments.json');
      // The latest run of every prompt version on the same set and judge, side by side.
      const { rows } = await db.query(
        `select distinct on (prompt_version, lessons is not null) prompt_version || case when lessons is not null then '+ctx' else '' end as prompt_version, scores from eval_runs
         where stage = $1 and set_hash = $2 and judge_version is not distinct from $3 order by prompt_version, lessons is not null, id desc`,
        [stage, r.set_hash, r.judge_version]);
      const keys = Object.keys(r.scores);
      const line = (cells: string[]) => cells.map((c, i) => c.padStart(Math.max(6, ['prompt', ...keys][i].length) + 2)).join('');
      console.log(line(['prompt', ...keys]));
      for (const row of rows) console.log(line([row.prompt_version, ...keys.map((k) => String(row.scores[k] ?? '-'))]));
      break;
    }
    case 'lessons': {
      await lessons(db, args);
      break;
    }
    case 'unmerge': {
      if (!args[0]) throw new Error('usage: fiber unmerge CALL_ID');
      if (!(await undoMerge(db, args[0]))) console.log('nothing to undo');
      // The merge dropped the claim's moves; the moves job only revisits claims inside its window, so an older claim needs a backfill.
      else console.log('unmerged; if the restored claim is older than the moves window, run `pnpm fiber moves --backfill` to recompute its moves');
      break;
    }
    case 'tail':
      if (args.includes('--items')) await tailItems(db, args.includes('--all'));
      else await tailSignals(db, args.includes('--all'), flag(args, '--prompt') ?? (await loadPrompt()).version);
      break;
    case 'label':
      await label(db, flag(args, '--prompt') ?? (await loadPrompt()).version);
      break;
    case 'score':
      await scoreReport(db);
      break;
    case 'eval':
      if (args[0] === 'arguments-video') {
        const r = await STAGE_EVALS['arguments-video'](db, { version: flag(args, '--prompt'), judge: flag(args, '--judge'), context: args.includes('--context') });
        console.log(`${C.bold}eval arguments-video ${r.prompt_version}${r.lessons ? '+ctx' : ''}${C.reset}${r.lessons ? ` (${r.lessons.length} lessons in context)` : ''}${r.judge_version ? ` judged by review ${r.judge_version}` : ''}: set ${r.set_hash}, ${r.n} examples, ${r.calls} new calls, cost_usd ${r.cost_usd.toFixed(4)}`);
        const { rows } = await db.query(
          `select distinct on (prompt_version, lessons is not null) prompt_version || case when lessons is not null then '+ctx' else '' end as prompt_version, scores from eval_runs
           where stage = $1 and set_hash = $2 and judge_version is not distinct from $3 order by prompt_version, lessons is not null, id desc`,
          [r.stage, r.set_hash, r.judge_version]);
        const keys = Object.keys(r.scores);
        const rowLine = (cells: string[]) => cells.map((c, i) => c.padStart(Math.max(6, ['prompt', ...keys][i].length) + 2)).join('');
        console.log(rowLine(['prompt', ...keys]));
        for (const row of rows) console.log(rowLine([row.prompt_version, ...keys.map((k) => String(row.scores[k] ?? '-'))]));
      } else {
        await evalCommand(db, args);
      }
      break;
    case 'stats':
      await stats(db);
      break;
    case 'cost':
      if (flag(args, '--from')) {
        await cost(db, new Date(flag(args, '--from')!), flag(args, '--to') ? new Date(flag(args, '--to')!) : new Date());
      } else {
        const to = new Date();
        await cost(db, new Date(to.getTime() - (flag(args, '--hours') ? Number(flag(args, '--hours')) : 24) * 3_600_000), to);
      }
      break;
    case 'speakers':
      await speakers(db, args);
      break;
    case 'alias': {
      const [sub, from, to] = positional(args);
      if (sub === 'add' && from && to) {
        const r = await addAlias(db, from, to, { ...human(args), name: flag(args, '--name') });
        console.log(`alias_of ${from} -> ${to}: moved ${r.moved.spans} spans, ${r.moved.speakers} speaker links, ${r.moved.edges} edges (revision ${r.revisionId})`);
      } else if (sub === 'retract' && from) {
        console.log((await retractAlias(db, from, human(args))) ? `retracted the alias of ${from}` : `${from} is not an alias`);
      } else if (sub === 'list') {
        const rows = (await db.query(
          `select a.src_id, a.dst_id, e.name, a.meta->>'reason' as reason, a.created_at from edges a join entities e on e.id = a.dst_id
           where a.rel = 'alias_of' and a.retracted_at is null order by a.created_at`)).rows;
        for (const r of rows) console.log(`${r.src_id.padEnd(28)} -> ${r.dst_id.padEnd(28)} ${r.name}  (${r.reason ?? 'no reason'})`);
        console.log(`${rows.length} aliases`);
      } else throw new Error(ALIAS_USAGE);
      break;
    }
    case 'speaker': {
      const [sub, session, label] = positional(args);
      if (sub !== 'retract' || !session || !label) throw new Error(SPEAKER_USAGE);
      const r = await retractSpeaker(db, session, label, { ...human(args), to: flag(args, '--to') ?? null });
      console.log(`speaker ${label} of ${session}: spans ${r.spans}, voices ${r.voices}, claims marked ${r.claims}`);
      break;
    }
    case 'clean':
      await clean(db, args);
      break;
    case 'edit':
      await edit(db, args);
      break;
    case 'revisions':
      await revisions(db, args);
      break;
    case 'photos': {
      const [sub, dir] = positional(args);
      if (sub !== 'import') throw new Error('usage: fiber photos import [DIR]');
      const from = dir ? pathToFileURL(resolve(dir) + '/') : new URL('../web/public/profiles/', import.meta.url);
      const r = await importPhotos(db, from);
      console.log(`photos: imported ${r.imported}, repointed ${r.rewritten} URL(s) from ${fileURLToPath(from)}`);
      break;
    }
    case 'profile': {
      const [sub, id] = positional(args);
      if (sub !== 'set' || !id) throw new Error('usage: fiber profile set ENTITY [--image URL|PATH] [--headline TEXT] [--url URL] [--summary TEXT] [--reason TEXT]');
      const actor = human(flag(args, '--reason') ? args : [...args, '--reason', 'profile pinned by hand']);
      const r = await setProfile(db, id, { image: flag(args, '--image'), headline: flag(args, '--headline'), url: flag(args, '--url'), summary: flag(args, '--summary') }, actor);
      console.log(`profile ${id}: ${r.profile.image_url ?? 'no photo'} · ${r.profile.headline ?? 'no headline'} (revision ${r.revisionId})`);
      break;
    }
    case 'undo': {
      const [id] = positional(args);
      if (!id) throw new Error('usage: fiber undo REVISION --reason TEXT');
      console.log(`undid revision ${id} (revision ${(await undoRevision(db, id, human(args))).revisionId})`);
      break;
    }
    case 'identity': {
      // The code-only identity stages, with no model call: voiceprint matching, speaker links, voiceprints.
      const v = await matchVoices(db);
      const a = await assignSpeakers(db);
      const p = await storeVoiceprints(db);
      console.log(`identity: ${v.matched} voices matched by voiceprint, `
        + `${a.linked} names linked, ${a.assigned} turns attributed, ${p.stored} voiceprints stored`);
      break;
    }
    case 'treasury': {
      // fiber treasury backfill [TREASURY_ID...]: SOL balances, SOL/USDC daily closes and value splits.
      if (args[0] !== 'backfill') throw new Error('usage: fiber treasury backfill [TREASURY_ID...]');
      const ids = args.slice(1).filter((a) => !a.startsWith('--'));
      const r = await backfillTreasury(db, ids.length ? ids : undefined);
      console.log(`candles: ${r.candles} days, ${r.first} to ${r.last}`);
      for (const i of r.issuers) console.log(`  ${i.id.padEnd(30)} ${String(i.balances).padStart(3)} balances, ${i.splits} splits, ${i.priced} priced`);
      break;
    }
    case 'speech': {
      const [sub, source] = args;
      if (sub === 'serve' && !process.env.SPEECH_TOKEN) {
        // Idles rather than exits: `pnpm start` would restart a crash every 10 s and fill speech.log.
        console.log('speech: GPU box not live yet (SPEECH_TOKEN is not set); not serving /speech/sync');
        await new Promise(() => setInterval(() => {}, 1 << 30)); // the timer keeps the process alive
      } else if (sub === 'serve') {
        const server = await serveSpeech(db);
        await new Promise((resolve) => server.on('close', resolve));
      } else if ((sub === 'on' || sub === 'off') && source) await setSpeech(db, source, sub === 'on');
      else if (sub === 'list') await speechList(db);
      else throw new Error('usage: fiber speech <serve | on SOURCE | off SOURCE | list>');
      break;
    }
    case 'stream': {
      const [sub, arg] = args;
      if (sub === 'stop' && arg) await stopStream(db, arg);
      else if (sub === 'status') await streamStatus(db);
      else throw new Error('usage: fiber stream <stop <session-id> | status>');
      break;
    }
    case 'videos': {
      const [sub] = args;
      if (sub === 'sync') {
        // The hourly service pass: the review and verdict steps for the video claims the main pipeline extracted since
        // the last pass. Videos themselves come in only as links (`fiber videos add`), which the stream box runs.
        const rv = await reviewOnce(db, { subjects: 'window', limit: null, predictionsOnly: args.includes('--predictions-only') });
        console.log(`${C.bold}review${C.reset}: ${rv.reviewed} claims reviewed, ${rv.calls} calls, ${rv.errors} errors, cost_usd ${rv.cost_usd.toFixed(4)}`);
        const { verdictsOnce } = await import('./verdicts/run.ts');
        const v = await verdictsOnce(db, {});
        const counts = Object.entries(v.byVerdict).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
        console.log(`${C.bold}verdicts${C.reset}: ${v.checked} checked (${counts}), ${v.errors} errors, cost_usd ${v.cost_usd.toFixed(4)}; open calls: ${v.open.checked} looked at, ${v.open.hit} came true`);
      } else if (sub === 'report') {
        const { videosReport, formatVideosReport } = await import('./videos/report.ts');
        console.log(formatVideosReport(await videosReport(db)));
      } else if (sub === 'add') {
        // A link for the stream box to run: transcribed, speakers separated and named, then claims like any video.
        const url = args.slice(1).find((a) => !a.startsWith('--'));
        if (!url) throw new Error('usage: fiber videos add URL [--images]');
        const { addLink } = await import('./videos/links.ts');
        const r = await addLink(db, url, { images: args.includes('--images') });
        console.log({ queued: `${r.videoId}: queued for the stream box`, requeued: `${r.videoId}: queued again with three fresh tries`, already_fetched: `${r.videoId}: already fetched, nothing to do (fiber videos rerun runs it again)`, rerun: '' }[r.result]);
      } else if (sub === 'rerun') {
        // A fetched video run again, as with the new naming: its claims are replaced once the new run is fetched.
        if (!args[1]) throw new Error('usage: fiber videos rerun VIDEO_ID [--images]');
        const { addLink, watchUrl } = await import('./videos/links.ts');
        const images = args.includes('--images') || (await db.query('select images from videos where video_id = $1', [args[1]])).rows[0]?.images === true;
        const r = await addLink(db, watchUrl(args[1]), { images, rerun: true });
        console.log({ queued: `${r.videoId}: queued for the stream box`, requeued: `${r.videoId}: queued again with three fresh tries`, already_fetched: '', rerun: `${r.videoId}: queued to run again; its claims are replaced when the new run is fetched` }[r.result]);
      } else if (sub === 'reread') {
        // The claims of a fetched video filed again by today's video prompt, from the transcript already stored. A new
        // prompt version starts no re-read on its own; this is how one is asked for.
        const ids = args.slice(1).filter((a) => !a.startsWith('--'));
        if (!ids.length && !args.includes('--all')) throw new Error('usage: fiber videos reread <VIDEO_ID... | --all>');
        const { requestReread } = await import('./pipeline/run.ts');
        const taken = await requestReread(db, args.includes('--all') ? 'all' : ids);
        console.log(taken.length ? `${taken.length} video${taken.length === 1 ? '' : 's'} will be read again on the next pipeline pass: ${taken.join(', ')}` : 'no fetched video with that id');
      } else if (sub === 'cancel') {
        if (!args[1]) throw new Error('usage: fiber videos cancel VIDEO_ID');
        const { cancelLink } = await import('./videos/links.ts');
        console.log((await cancelLink(db, args[1])) ? `${args[1]}: cancelled` : `${args[1]}: no waiting link run to cancel`);
      } else if (sub === 'remove') {
        if (!args[1]) throw new Error('usage: fiber videos remove VIDEO_ID');
        const { removeLink } = await import('./videos/links.ts');
        console.log((await removeLink(db, args[1])) ? `${args[1]}: removed` : `${args[1]}: no cancelled or failed link run without a transcript to remove`);
      } else if (sub === 'queue') {
        const { linkQueue } = await import('./videos/links.ts');
        const q = await linkQueue(db);
        if (q.length === 0) console.log('no link runs');
        for (const v of q) {
          const state = v.status === 'fetched' ? 'done' : v.status === 'cancelled' ? 'cancelled' : v.session_status ? 'running'
            : v.status === 'error' && v.attempts >= 3 ? 'failed' : 'queued';
          console.log(`${v.video_id}  ${state.padEnd(9)}  ${v.images ? 'picture' : '       '}  ${v.requested_at?.toISOString().slice(0, 16).replace('T', ' ') ?? '-'}  ${v.title.slice(0, 70)}${v.error ? `  (${v.error.slice(0, 80)})` : ''}`);
        }
      } else throw new Error('usage: fiber videos <add URL [--images] | rerun VIDEO_ID [--images] | reread <VIDEO_ID... | --all> | cancel VIDEO_ID | remove VIDEO_ID | queue | sync | report>');
      break;
    }
    case 'verdicts': {
      const { verdictsOnce } = await import('./verdicts/run.ts');
      const limit = flag(args, '--limit');
      if (limit !== undefined && !(Number(limit) > 0)) throw new Error('usage: fiber verdicts [--limit N]');
      const s = await verdictsOnce(db, { limit: limit ? Number(limit) : undefined });
      const counts = Object.entries(s.byVerdict).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
      console.log(`${C.bold}verdicts${C.reset}: ${s.checked} checked (${counts}), ${s.errors} errors, cost_usd ${s.cost_usd.toFixed(4)}; open calls: ${s.open.checked} looked at, ${s.open.hit} came true`);
      break;
    }
    case 'moves': {
      const { computeMoves } = await import('./moves.ts');
      const { computeStoryMoves } = await import('./story-moves.ts');
      for (;;) {
        const result = await computeMoves(db, Date.now(), args.includes('--backfill'));
        console.log(`moves: ${result.saved} saved across ${result.claims} claims with targets`);
        const storyResult = await computeStoryMoves(db, Date.now());
        console.log(`story moves: ${storyResult.moves} saved across ${storyResult.stories} stories`);
        if (!args.includes('--watch')) break;
        await new Promise((r) => setTimeout(r, 5 * 60_000));
      }
      break;
    }
    case 'x': {
      const [sub, action, rawHandle] = positional(args);
      if (sub === 'report') {
        const daysFlag = flag(args, '--days');
        if (args.includes('--days') && daysFlag === undefined) throw new Error('usage: fiber x report [--days N]');
        const days = daysFlag === undefined ? 7 : Number(daysFlag);
        if (!Number.isInteger(days) || days < 1) throw new Error('usage: fiber x report [--days N]');
        const { xReport, sampleRecentPosts, formatXReport } = await import('./x/report.ts');
        const [r, sample] = await Promise.all([xReport(db, days), sampleRecentPosts(db, 5, 24)]);
        console.log(formatXReport(r, sample, days));
      } else if (sub === 'crowd') {
        const { addAccount, listCrowd, removeAccount } = await import('./x/crowd.ts');
        if (action === 'list') {
          const rows = await listCrowd(db);
          for (const r of rows) {
            const added = r.added_at.toISOString().slice(0, 10);
            const reason = r.added_reason ? `  ${r.added_reason}` : '';
            const line = `${('@' + r.handle).padEnd(18)} ${r.origin.padEnd(6)} ${r.status.padEnd(8)} ${added}${reason}`;
            console.log(r.status === 'removed' ? `${C.dim}${line}${C.reset}` : line);
          }
          console.log(`${rows.length} accounts`);
        } else if (action === 'add' && rawHandle) {
          const r = await addAccount(db, rawHandle, human(args));
          console.log(`added @${r.handle}: revision ${r.revisionId}`);
        } else if (action === 'remove' && rawHandle) {
          const r = await removeAccount(db, rawHandle, human(args));
          console.log(`removed @${r.handle}: revision ${r.revisionId}`);
        } else {
          throw new Error(X_USAGE);
        }
      } else {
        throw new Error(X_USAGE);
      }
      break;
    }
    case 'topics': {
      const [sub, id] = positional(args);
      if (sub === 'discover') {
        const s = await discoverOnce(db);
        console.log(
          `${C.bold}topics${C.reset}: ${s.proposed} proposed, ${s.created.length} created, ${s.refused.length} refused, ${s.reread} re-read, cost_usd ${s.cost_usd.toFixed(4)}`,
        );
        for (const created of s.created) console.log(`  + ${created}`);
        for (const r of s.refused) console.log(`  ${C.dim}- ${r.name}: ${r.reason}${C.reset}`);
      } else if (sub === 'list') {
        const rows = await listTopics(db);
        for (const t of rows) {
          const date = t.at ? t.at.slice(0, 10) : '-';
          const phrases = t.phrases.join(', ') || '-';
          const targets = t.targets.join(', ') || '-';
          const status = t.status !== 'live' ? `  [${t.status}]` : '';
          const line = `${t.id.padEnd(28)} ${date}  ${String(t.authors).padStart(2)} authors  phrases: ${phrases}  targets: ${targets}${status}`;
          console.log(t.status === 'retracted' ? `${C.dim}${line}${C.reset}` : line);
        }
        console.log(`${rows.length} topics`);
      } else if (sub === 'retract' && id) {
        const r = await retractTopic(db, id, human(args));
        console.log(`retract ${id}: revision ${r.revisionId}`);
      } else {
        throw new Error(TOPICS_USAGE);
      }
      break;
    }
    case 'mcp': {
      const [target] = positional(args);
      const pro = args.includes('--pro');
      let tools;
      if (!target) {
        tools = pro ? coingeckoProTools : allTools;
      } else if (target === 'all') {
        tools = allTools;
      } else if (target === 'coingecko') {
        tools = pro ? coingeckoProTools : coingeckoTools;
      } else if (target === 'wiki') {
        tools = wikiTools;
      } else if (target === 'web') {
        tools = webTools;
      } else {
        throw new Error('usage: fiber mcp [all | coingecko | wiki | web] [--pro]');
      }
      await serveMcpStdio(tools, { db });
      break;
    }
    default:
      console.log('usage: fiber <migrate | seed | avatars [ID...] [--limit N] [--concurrency N] [--force] [--dry-run] | images [--limit N] | enrich [ID...] [--all] [--force] | poll [--once] | extract [--once] [--limit N] [--prompt vN] [--source ID] | classify [--backfill] [--source ID] [--limit N] [--prompt vN] | moves [--backfill] [--watch] | stories [--since YYYY-MM-DD] [--limit N] [--once] | debates | pipeline [--once] [--streams] [--limit N] [--max-age-days N] [--concurrency N] [--gate-concurrency N] [--prompt vN] [--context | --no-context] | unmerge CALL_ID | lessons <list [--agent A] [--status S] | add --agent A --scope SCOPE --body TEXT | retire ID --reason TEXT | promote ID --to TEXT | mine | score | consolidate entity:ID [--agent A] [--apply]> | review [--windows] [--limit N] [--prompt vN] | review-set arguments [--n N] | review-eval <arguments | review> --prompt vN [--judge vN] [--context [--semantic]] | tail [--all] [--items] [--prompt vN] | label [--prompt vN] | score | stats | cost [--hours N | --from ISO [--to ISO]] | speakers [SESSION] | speakers backfill | alias <add FROM TO --reason TEXT [--name NAME] | retract FROM --reason TEXT | list> | speaker retract SESSION LABEL --reason TEXT [--to PERSON] | clean [--limit N] [--prompt vN] | clean pending | clean <approve | reject> ID --reason TEXT | edit <merge CLAIM CLAIM | retract-edge EDGE | rename ENTITY NAME | span-speaker SPAN PERSON|none | noise SPAN LABEL | reextract CLAIM> --reason TEXT | revisions [--limit N] [--actor A] | undo REVISION --reason TEXT | photos import [DIR] | profile set ENTITY [--image URL|PATH] [--headline TEXT] [--url URL] | identity | stream <stop ID | status> | speech <serve | on SOURCE | off SOURCE | list> | treasury backfill [ID...] | verdicts [--limit N] | x report [--days N] | x crowd <list | add @HANDLE --reason TEXT | remove @HANDLE --reason TEXT> | topics <discover | list | retract ID --reason TEXT> | mcp [all | coingecko | wiki | web] [--pro] | eval <set | v2 | report> [--n N]>');
      process.exitCode = cmd ? 1 : 0;
  }
} finally {
  await shadowsSettled();
  await db.end();
}
