import { readdir, readFile } from 'node:fs/promises';
import { transaction, type Db } from './db/pool.ts';
import { runClaude, type ClaudeMeta, type Model, type RunClaude } from './llm.ts';

export const MACRO_MARKETS = [
  'rates',
  'inflation',
  'equities',
  'credit',
  'usd',
  'oil',
  'labor',
  'liquidity',
] as const;

// Verified real CoinGecko category_ids from GET /coins/categories/list.
export const CATEGORY_IDS = [
  'solana-ecosystem',
  'solana-meme-coins',
  'artificial-intelligence',
  'depin',
  'real-world-assets-rwa',
  'decentralized-finance-defi',
] as const;

export const DIRECTIONS = ['up', 'down', 'neutral'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type MarketTag = { target: string; direction: Direction };

export type LinkedEntity = {
  id: string;
  name: string;
  type: 'asset' | 'person' | 'org';
  role: 'subject' | 'mentioned';
  coingecko_id: string | null;
};

export type ClassifyInput = {
  source_id: string;
  source_kind: string;
  statement: string;
  quote: string;
  entities: LinkedEntity[];
};

export type SignalToClassify = ClassifyInput & {
  id: string;
  item_id: string;
};

const DIR = new URL('../prompts/classify/', import.meta.url);
export const CLASSIFY_VERSION = 'v1';

export async function loadClassifyPrompt(version?: string): Promise<{ version: string; body: string }> {
  const versions = (await readdir(DIR))
    .map((f) => /^v(\d+)\.md$/.exec(f)?.[1])
    .filter((n) => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
    .map((n) => `v${n}`);
  const chosen = version ?? CLASSIFY_VERSION;
  if (!chosen || !versions.includes(chosen)) {
    throw new Error(`no prompt ${chosen ?? ''} in prompts/classify (have ${versions.join(', ')})`);
  }
  return { version: chosen, body: await readFile(new URL(`${chosen}.md`, DIR), 'utf8') };
}

export function buildTargets(coinIds: string[]): string[] {
  const coins = [...new Set(coinIds.map((id) => id.trim()).filter(Boolean))]
    .sort()
    .map((id) => `coin:${id}`);
  const cats = CATEGORY_IDS.map((id) => `cat:${id}`);
  return [...MACRO_MARKETS, ...cats, ...coins];
}

export function buildClassifySchema(targets: string[]) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['markets'],
    properties: {
      markets: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['target', 'direction'],
          properties: {
            target: { type: 'string', enum: targets },
            direction: { type: 'string', enum: DIRECTIONS },
          },
        },
      },
    },
  };
}

export function classifyMessage(signal: ClassifyInput): string {
  const entityLines = signal.entities.length
    ? signal.entities.map((e) => {
        const coin = e.type === 'asset' && e.coingecko_id ? ` -> coin:${e.coingecko_id}` : '';
        return `- ${e.name} (${e.type}, ${e.role}, ${e.id}${coin})`;
      })
    : ['- none'];
  return [
    `Source: ${signal.source_id} (${signal.source_kind})`,
    `Statement: ${signal.statement}`,
    `Quote: ${signal.quote || '(none)'}`,
    'Linked entities:',
    ...entityLines,
  ].join('\n');
}

const DIRECTION_SET = new Set<string>(DIRECTIONS);

export function validateMarkets(output: unknown, allowed: ReadonlySet<string>): MarketTag[] | null {
  if (!output || typeof output !== 'object') return null;
  const raw = (output as { markets?: unknown }).markets;
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const result: MarketTag[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { target, direction } = entry as { target?: unknown; direction?: unknown };
    if (typeof target !== 'string' || !allowed.has(target)) continue;
    if (typeof direction !== 'string' || !DIRECTION_SET.has(direction)) continue;
    if (seen.has(target)) continue;
    seen.add(target);
    result.push({ target, direction: direction as Direction });
  }
  return result;
}

export type ClassifyContext = {
  prompt: { version: string; body: string };
  targets: string[];
  allowed: ReadonlySet<string>;
  schema: object;
  run?: RunClaude;
  model?: Model;
};

export async function classifySignal(
  db: Db,
  signal: SignalToClassify,
  ctx: ClassifyContext,
): Promise<{ markets: MarketTag[]; meta: ClaudeMeta }> {
  const input = classifyMessage(signal);
  const run = ctx.run ?? runClaude;
  const { output, meta } = await run({
    system: ctx.prompt.body,
    schema: ctx.schema,
    user: input,
    model: ctx.model ?? 'haiku',
    thinking: false,
  });
  const validated = meta.error ? null : validateMarkets(output, ctx.allowed);
  let error = meta.error ?? (validated === null ? 'structured_output has no markets array' : null);
  const markets = error ? [] : validated!;
  const usage = meta.usage && { ...meta.usage, cost_usd: meta.cost_usd };
  const storedOutput = JSON.stringify({ signal_id: String(signal.id), markets: error ? null : markets });

  await transaction(db, async (client) => {
    await client.query(
      `insert into llm_calls (item_id, step, prompt_version, model, input, output, error, duration_ms, usage)
       values ($1, 'classify', $2, $3, $4, $5, $6, $7, $8)`,
      [signal.item_id, ctx.prompt.version, meta.model, input, storedOutput, error, meta.duration_ms, usage],
    );
    if (!error) {
      await client.query('delete from signal_markets where signal_id = $1', [signal.id]);
      // Moves priced for the old tags would outlive them; the next moves pass reprices the current ones.
      await client.query('delete from signal_moves where signal_id = $1', [signal.id]);
      if (markets.length > 0) {
        await client.query(
          `insert into signal_markets (signal_id, target, direction, prompt_version)
           select $1, t, d, $4 from unnest($2::text[], $3::text[]) as u(t, d)`,
          [signal.id, markets.map((m) => m.target), markets.map((m) => m.direction), ctx.prompt.version],
        );
      }
    }
  });

  return { markets, meta: { ...meta, error } };
}

async function pendingSignals(
  db: Db,
  version: string,
  opts: { backfill: boolean; source: string | null; limit: number | null },
): Promise<SignalToClassify[]> {
  const { rows } = await db.query(
    `select s.id::text as id, s.item_id, i.source_id, src.kind as source_kind, s.statement, s.quote,
            coalesce((
              select json_agg(json_build_object(
                'id', e.id,
                'name', e.name,
                'type', e.type,
                'role', se.role,
                'coingecko_id', coalesce(e.meta->>'coingecko_id', substring(e.id from '^cg:(.+)$'))
              ) order by se.role desc, e.id)
              from signal_entities se
              join entities e on e.id = se.entity_id
              where se.signal_id = s.id
            ), '[]'::json) as entities
     from signals s
     join items i on i.id = s.item_id
     join sources src on src.id = i.source_id
     where s.status = 'ok'
       and ($2::boolean or coalesce(i.published_at, s.created_at) > now() - interval '24 hours')
       and ($3::text is null or i.source_id = $3)
       and not exists (
         select 1 from signal_markets sm
         where sm.signal_id = s.id and sm.prompt_version = $1
       )
       and not exists (
         select 1 from llm_calls c
         where c.item_id = s.item_id and c.step = 'classify' and c.prompt_version = $1
           and c.error is null and c.output->>'signal_id' = s.id::text
       )
       and (
         select count(*) from llm_calls c
         where c.item_id = s.item_id and c.step = 'classify' and c.prompt_version = $1
           and c.error is not null and c.output->>'signal_id' = s.id::text
       ) < 3
     order by coalesce(i.published_at, s.created_at) desc, s.id desc
     limit $4`,
    [version, opts.backfill, opts.source, opts.limit],
  );
  return rows;
}

export type ClassifySummary = {
  version: string;
  signals: number;
  classified: number;
  tags: number;
  empty: number;
  errors: number;
  duration_ms: number;
  cost_usd: number;
};

export async function classifyOnce(
  db: Db,
  opts: {
    backfill?: boolean;
    source?: string | null;
    limit?: number | null;
    version?: string;
    run?: RunClaude;
    model?: Model;
  } = {},
): Promise<ClassifySummary> {
  const prompt = await loadClassifyPrompt(opts.version);
  // Coins on offer are the claim's own assets plus BTC and SOL, so the enum stays small as the registry grows.
  const contextFor = (sig: SignalToClassify): ClassifyContext => {
    const targets = buildTargets(['bitcoin', 'solana', ...sig.entities.flatMap((e) => (e.coingecko_id ? [e.coingecko_id] : []))]);
    return { prompt, targets, allowed: new Set(targets), schema: buildClassifySchema(targets), run: opts.run, model: opts.model };
  };
  const pending = await pendingSignals(db, prompt.version, {
    backfill: opts.backfill ?? false,
    source: opts.source ?? null,
    limit: opts.limit ?? null,
  });

  const sum: ClassifySummary = {
    version: prompt.version,
    signals: pending.length,
    classified: 0,
    tags: 0,
    empty: 0,
    errors: 0,
    duration_ms: 0,
    cost_usd: 0,
  };

  for (const [n, sig] of pending.entries()) {
    const { markets, meta } = await classifySignal(db, sig, contextFor(sig));
    sum.duration_ms += meta.duration_ms ?? 0;
    sum.cost_usd += meta.cost_usd ?? 0;
    if (meta.error) {
      sum.errors++;
      console.log(`[${n + 1}/${pending.length}] classify ${prompt.version} #${sig.id} ${sig.source_id} -> ERROR ${meta.error}`);
    } else {
      sum.classified++;
      sum.tags += markets.length;
      if (markets.length === 0) sum.empty++;
      const tagStr = markets.length ? markets.map((m) => `${m.target}:${m.direction}`).join(' ') : 'none';
      const sec = meta.duration_ms ? `${(meta.duration_ms / 1000).toFixed(1)}s` : '-';
      console.log(`[${n + 1}/${pending.length}] classify ${prompt.version} #${sig.id} ${sig.source_id} -> ${tagStr} (${sec})`);
    }
  }

  return sum;
}
