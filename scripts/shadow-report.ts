// How often a shadow model (FIBER_SHADOW_<STEP>) agreed with the live model on prod calls, per step.
// Every disagreement (or, for steps with no decision field, the first 20 pairs) goes to eval/runs/shadow-<step>.md to read.
// Usage: node --env-file=.env scripts/shadow-report.ts [hours=24]
import { mkdirSync, writeFileSync } from 'node:fs';
import { makePool } from '../src/db/pool.ts';
import { agreement, DECISIONS, pairOf } from '../src/shadow-report.ts';

const hours = Number(process.argv[2] ?? 24);
const db = makePool();
const { rows } = await db.query(
  `select m.step, m.id::text, m.model as main_model, s.model as shadow_model, m.input, m.output as main, s.output as shadow, s.error as shadow_error,
          coalesce((m.usage->>'cost_usd')::float8, 0) as main_cost, coalesce((s.usage->>'cost_usd')::float8, 0) as shadow_cost
   from llm_calls s join llm_calls m on m.id::text = s.context->>'shadow_of'
   where s.step like '%:shadow' and s.created_at > now() - make_interval(hours => $1) and m.error is null
   order by m.step, m.id`,
  [hours],
);
await db.end();

const out = new URL('../eval/runs/', import.meta.url);
mkdirSync(out, { recursive: true });
const block = (r: (typeof rows)[number]) => [
  `## call ${r.id}`, '', '```', r.input.slice(0, 1500), '```', '',
  `**${r.main_model}**`, '', '```json', JSON.stringify(r.main, null, 1), '```', '',
  `**${r.shadow_model}**${r.shadow_error ? ` error: ${r.shadow_error}` : ''}`, '', '```json', JSON.stringify(r.shadow, null, 1), '```', '',
].join('\n');

console.log('| step | pairs | shadow errors | agree % | main $ | shadow $ |\n|---|---|---|---|---|---|');
for (const step of [...new Set(rows.map((r) => r.step))]) {
  const rs = rows.filter((r) => r.step === step);
  const cost = (k: 'main_cost' | 'shadow_cost') => rs.reduce((a, r) => a + r[k], 0).toFixed(3);
  const errors = rs.filter((r) => pairOf(r).shadow === null).length;
  let agree = '-';
  let picked = rs.slice(0, 20);
  if (DECISIONS[step]) {
    const a = agreement(step, rs.map(pairOf));
    agree = a.rate === null ? '-' : (100 * a.rate).toFixed(1);
    picked = a.disagreements.map((i) => rs[i]);
    if (step === 'resolve') {
      const same3 = rs.filter((r) => pairOf(r).shadow && r.main.verdict === r.shadow.verdict).length;
      agree += ` (3-way ${(100 * same3 / Math.max(1, a.n)).toFixed(1)})`;
    }
  }
  console.log(`| ${step} | ${rs.length} | ${errors} | ${agree} | ${cost('main_cost')} | ${cost('shadow_cost')} |`);
  writeFileSync(new URL(`shadow-${step}.md`, out), `# ${step}: ${DECISIONS[step] ? 'disagreements' : 'first 20 pairs'}, last ${hours} h\n\n${picked.map(block).join('\n')}`);
}
