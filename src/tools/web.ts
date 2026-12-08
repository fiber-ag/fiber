import { articleParagraphs, ogImage } from '../images.ts';
import { cleanText } from '../rss.ts';
import type { AgentTool } from './types.ts';

const ARTICLE_USER_AGENT = 'Mozilla/5.0 (compatible; fiber-news-research)';
const SEC_USER_AGENT = 'FiberResearch/1.0 (contact@fiber.research)';
const TIMEOUT_MS = 15_000;
const ARTICLE_MAX_BYTES = 1_500_000;
const SEC_MAX_BYTES = 2_000_000;
const HEAD_BYTES = 300_000;

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || host === '[::1]'
    || host === '::1'
    || host === '[::]'
    || host === '::'
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true;
  }
  if (host.startsWith('[fc') || host.startsWith('[fd') || host.startsWith('[fe80:') || host.startsWith('[::ffff:')) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

export function assertPublicHttpUrl(raw: string): URL {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Missing required string parameter: url');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  }
  if (isPrivateHost(url.hostname)) {
    throw new Error(`Refusing to fetch private or loopback host: ${url.hostname}`);
  }
  return url;
}

function assertSecUrl(raw: string): URL {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Missing required string parameter: url');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`SEC filing URL must use https: ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== 'sec.gov' && !host.endsWith('.sec.gov')) {
    throw new Error(`SEC filing URL must be on sec.gov: ${url.hostname}`);
  }
  return url;
}

export async function readBoundedText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const buf = Buffer.from(await res.text(), 'utf8');
    if (buf.byteLength > maxBytes) {
      return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
    }
    return { text: buf.toString('utf8'), truncated: false };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let total = 0;
  let truncated = false;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: true });
        truncated = true;
        await reader.cancel();
        break;
      }
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text, truncated };
}

function clampMaxChars(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(40_000, Math.max(500, Math.trunc(n)));
}

const fetchArticleTextTool: AgentTool = {
  name: 'fetch_article_text',
  description: 'Fetch a public web article or plain-text page and extract its title, lead image, and readable paragraph text.',
  input_schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Public http(s) URL of the article to fetch.' },
      max_chars: {
        type: 'integer',
        minimum: 500,
        maximum: 40000,
        description: 'Maximum characters of extracted text to return (500-40000, default 12000).',
      },
    },
    required: ['url'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const parsedUrl = assertPublicHttpUrl(input.url as string);
    const maxChars = clampMaxChars(input.max_chars, 12_000);
    const fetchFn = ctx.fetch ?? globalThis.fetch;

    const res = await fetchFn(parsedUrl.toString(), {
      headers: { 'user-agent': ARTICLE_USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const finalUrl = res.url ? assertPublicHttpUrl(res.url).toString() : parsedUrl.toString();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${finalUrl}`);
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const isPlain = contentType.includes('text/plain');
    const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml');
    if (!isPlain && !isHtml) {
      throw new Error(`Unsupported content-type for article extraction: ${contentType || 'unknown'}`);
    }

    const { text: rawText, truncated: byteTruncated } = await readBoundedText(res, ARTICLE_MAX_BYTES);

    if (isPlain) {
      const normalized = rawText.trim();
      const paragraphs = normalized ? normalized.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean) : [];
      const charTruncated = normalized.length > maxChars;
      return {
        url: finalUrl,
        title: null,
        image: null,
        text: charTruncated ? normalized.slice(0, maxChars) : normalized,
        paragraph_count: paragraphs.length,
        truncated: byteTruncated || charTruncated,
      };
    }

    const titleMatch = rawText.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? cleanText(titleMatch[1]) || null : null;
    const image = ogImage(rawText.slice(0, HEAD_BYTES), finalUrl);
    const paragraphs = articleParagraphs(rawText);
    const joined = paragraphs.join('\n\n');
    const charTruncated = joined.length > maxChars;

    return {
      url: finalUrl,
      title,
      image,
      text: charTruncated ? joined.slice(0, maxChars) : joined,
      paragraph_count: paragraphs.length,
      truncated: byteTruncated || charTruncated,
    };
  },
};

const secFetchFilingTool: AgentTool = {
  name: 'sec_fetch_filing',
  description: 'Fetch an SEC EDGAR filing or submissions JSON from sec.gov with a compliant User-Agent and clean text extraction.',
  input_schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'HTTPS URL on sec.gov or *.sec.gov.' },
      max_chars: {
        type: 'integer',
        minimum: 500,
        maximum: 40000,
        description: 'Maximum characters of returned text or JSON (500-40000, default 15000).',
      },
    },
    required: ['url'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const parsedUrl = assertSecUrl(input.url as string);
    const maxChars = clampMaxChars(input.max_chars, 15_000);
    const fetchFn = ctx.fetch ?? globalThis.fetch;

    const res = await fetchFn(parsedUrl.toString(), {
      headers: {
        'user-agent': SEC_USER_AGENT,
        accept: 'application/json, text/html, application/xml, text/plain',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const finalUrl = res.url ? assertSecUrl(res.url).toString() : parsedUrl.toString();
    if (!res.ok) {
      throw new Error(`SEC HTTP ${res.status} fetching ${finalUrl}`);
    }

    const contentType = res.headers.get('content-type') ?? '';
    const { text: rawText, truncated: byteTruncated } = await readBoundedText(res, SEC_MAX_BYTES);

    const isJson = contentType.toLowerCase().includes('json') || parsedUrl.pathname.toLowerCase().endsWith('.json');
    if (isJson) {
      let compact = rawText.trim();
      try {
        compact = JSON.stringify(JSON.parse(rawText));
      } catch {
        // Keep bounded raw string if truncated mid-JSON.
      }
      const charTruncated = compact.length > maxChars;
      return {
        url: finalUrl,
        content_type: contentType,
        text: charTruncated ? compact.slice(0, maxChars) : compact,
        truncated: byteTruncated || charTruncated,
      };
    }

    const stripped = rawText.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ');
    const cleaned = cleanText(stripped);
    const charTruncated = cleaned.length > maxChars;
    return {
      url: finalUrl,
      content_type: contentType,
      text: charTruncated ? cleaned.slice(0, maxChars) : cleaned,
      truncated: byteTruncated || charTruncated,
    };
  },
};

export const webTools: readonly AgentTool[] = [
  fetchArticleTextTool,
  secFetchFilingTool,
];

export const webToolMap: Map<string, AgentTool> = new Map(webTools.map((t) => [t.name, t]));
