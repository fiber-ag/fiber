import type { AgentTool, ToolContext } from './types.ts';

const WIKI_USER_AGENT = 'fiber-research/1.0 (https://github.com/fiber)';
const TIMEOUT_MS = 15_000;

function reqString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Missing required string parameter: ${key}`);
  }
  return val.trim();
}

function parseLanguage(raw: unknown, strict: boolean): string {
  if (raw === undefined || raw === null || raw === '') return 'en';
  if (typeof raw !== 'string') throw new Error('Invalid language parameter');
  const lang = raw.trim().toLowerCase();
  const pattern = strict ? /^[a-z]{2,3}$/ : /^[a-z]{2,3}(?:-[a-z0-9]+)?$/;
  if (!pattern.test(lang)) {
    throw new Error(`Invalid language code: ${raw}`);
  }
  return lang;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

async function fetchJson(url: string, ctx: ToolContext, label: string): Promise<Record<string, unknown>> {
  const fetchFn = ctx.fetch ?? globalThis.fetch;
  const res = await fetchFn(url, {
    headers: { 'user-agent': WIKI_USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

type ClaimStatement = {
  rank?: string;
  mainsnak?: { datavalue?: { value?: unknown } };
};

function claimString(claims: Record<string, unknown> | undefined, prop: string): string | null {
  const list = claims?.[prop];
  if (!Array.isArray(list)) return null;
  const statements = list as ClaimStatement[];
  const hasString = (c: ClaimStatement) => typeof c?.mainsnak?.datavalue?.value === 'string';
  const chosen =
    statements.find((c) => c?.rank === 'preferred' && hasString(c))
    ?? statements.find((c) => c?.rank !== 'deprecated' && hasString(c))
    ?? statements.find(hasString);
  return (chosen?.mainsnak?.datavalue?.value as string | undefined) ?? null;
}

function normalizeWikiUrl(raw: unknown, fallbackId?: string): string | null {
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    return trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  }
  return fallbackId ? `https://www.wikidata.org/wiki/${fallbackId}` : null;
}

const wikidataSearchTool: AgentTool = {
  name: 'wikidata_search',
  description: 'Search Wikidata entities by name or keyword to find QIDs, labels, descriptions, and aliases.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query string.' },
      language: { type: 'string', description: "Language code (default 'en')." },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum results to return (1-20, default 7).' },
      type: { type: 'string', description: "Entity type (default 'item')." },
    },
    required: ['query'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const query = reqString(input, 'query');
    const language = parseLanguage(input.language, false);
    const limit = clampInt(input.limit, 7, 1, 20);
    const type = typeof input.type === 'string' && input.type.trim() ? input.type.trim() : 'item';

    const params = new URLSearchParams({
      action: 'wbsearchentities',
      format: 'json',
      language,
      limit: String(limit),
      search: query,
      type,
    });
    const data = await fetchJson(`https://www.wikidata.org/w/api.php?${params.toString()}`, ctx, 'Wikidata');
    const rawResults = Array.isArray(data.search) ? (data.search as Record<string, unknown>[]) : [];
    const results = rawResults.map((item) => {
      const id = typeof item.id === 'string' ? item.id : '';
      return {
        id,
        label: typeof item.label === 'string' ? item.label : null,
        description: typeof item.description === 'string' ? item.description : null,
        url: normalizeWikiUrl(item.url ?? item.concepturi, id || undefined),
        aliases: Array.isArray(item.aliases) ? item.aliases.filter((a): a is string => typeof a === 'string') : [],
      };
    });
    return { query, results };
  },
};

const wikidataGetEntityTool: AgentTool = {
  name: 'wikidata_get_entity',
  description: 'Fetch structured metadata for a Wikidata entity by QID (labels, description, aliases, Wikipedia link, website, X handle, ticker).',
  input_schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: "Wikidata QID (e.g. 'Q11571')." },
      language: { type: 'string', description: "Language code (default 'en')." },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const rawId = reqString(input, 'id');
    if (!/^Q\d+$/i.test(rawId)) {
      throw new Error(`Invalid Wikidata QID: ${rawId}`);
    }
    const id = rawId.toUpperCase();
    const language = parseLanguage(input.language, false);
    const siteKey = `${language}wiki`;

    const params = new URLSearchParams({
      action: 'wbgetentities',
      format: 'json',
      ids: id,
      props: 'labels|descriptions|aliases|claims|sitelinks',
      languages: language,
      sitefilter: siteKey,
    });
    const data = await fetchJson(`https://www.wikidata.org/w/api.php?${params.toString()}`, ctx, 'Wikidata');
    const entities = data.entities as Record<string, Record<string, unknown>> | undefined;
    const entity = entities?.[id];
    if (!entity || 'missing' in entity) {
      throw new Error(`Wikidata entity not found: ${id}`);
    }

    const labels = entity.labels as Record<string, { value?: string }> | undefined;
    const descriptions = entity.descriptions as Record<string, { value?: string }> | undefined;
    const aliasesMap = entity.aliases as Record<string, Array<{ value?: string }>> | undefined;
    const claims = entity.claims as Record<string, unknown> | undefined;
    const sitelinks = entity.sitelinks as Record<string, { title?: string; url?: string }> | undefined;

    const sitelink = sitelinks?.[siteKey];
    const wikipediaTitle = typeof sitelink?.title === 'string' ? sitelink.title : null;
    const wikipediaUrl = wikipediaTitle
      ? (typeof sitelink?.url === 'string' && sitelink.url.trim()
        ? sitelink.url.trim()
        : `https://${language}.wikipedia.org/wiki/${encodeURIComponent(wikipediaTitle.replace(/ /g, '_'))}`)
      : null;

    return {
      id: typeof entity.id === 'string' ? entity.id : id,
      label: labels?.[language]?.value ?? null,
      description: descriptions?.[language]?.value ?? null,
      aliases: (aliasesMap?.[language] ?? []).map((a) => a.value).filter((v): v is string => typeof v === 'string'),
      wikipedia_title: wikipediaTitle,
      wikipedia_url: wikipediaUrl,
      website: claimString(claims, 'P856'),
      x_handle: claimString(claims, 'P2002'),
      ticker: claimString(claims, 'P249'),
      wikidata_url: `https://www.wikidata.org/wiki/${id}`,
    };
  },
};

const wikipediaSummaryTool: AgentTool = {
  name: 'wikipedia_summary',
  description: 'Fetch the plain-text introductory summary and canonical URL of a Wikipedia article.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Wikipedia article title.' },
      language: { type: 'string', description: "2-3 letter Wikipedia language code (default 'en')." },
    },
    required: ['title'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const title = reqString(input, 'title');
    const language = parseLanguage(input.language, true);

    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      prop: 'extracts',
      exintro: '1',
      explaintext: '1',
      redirects: '1',
      titles: title,
    });
    const data = await fetchJson(`https://${language}.wikipedia.org/w/api.php?${params.toString()}`, ctx, 'Wikipedia');
    const query = data.query as { pages?: Record<string, Record<string, unknown>> } | undefined;
    const page = query?.pages ? Object.values(query.pages)[0] : undefined;
    if (!page || page.pageid === undefined || 'missing' in page) {
      throw new Error(`Wikipedia page not found: ${title}`);
    }

    const resolvedTitle = typeof page.title === 'string' ? page.title : title;
    return {
      title: resolvedTitle,
      pageid: page.pageid,
      extract: typeof page.extract === 'string' ? page.extract : '',
      url: `https://${language}.wikipedia.org/wiki/${encodeURIComponent(resolvedTitle.replace(/ /g, '_'))}`,
    };
  },
};

export const wikiTools: readonly AgentTool[] = [
  wikidataSearchTool,
  wikidataGetEntityTool,
  wikipediaSummaryTool,
];

export const wikiToolMap: Map<string, AgentTool> = new Map(wikiTools.map((t) => [t.name, t]));
