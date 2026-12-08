import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allTools, toolRegistry, webToolMap, webTools, wikiToolMap, wikiTools } from '../src/tools/index.ts';

type RecordedCall = { url: string; headers: Record<string, string> };

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = [];
  const fn: typeof globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    calls.push({ url, headers });
    return handler(url, init);
  }) as typeof globalThis.fetch;
  return { fn, calls };
}

test('wikiTools, webTools, and allTools counts and unique names', () => {
  assert.equal(wikiTools.length, 3);
  assert.equal(wikiToolMap.size, 3);
  assert.equal(webTools.length, 2);
  assert.equal(webToolMap.size, 2);
  assert.equal(allTools.length, 26);
  assert.equal(toolRegistry.size, 26);

  const names = new Set(allTools.map((t) => t.name));
  assert.equal(names.size, 26);
  for (const name of [
    'wikidata_search',
    'wikidata_get_entity',
    'wikipedia_summary',
    'fetch_article_text',
    'sec_fetch_filing',
  ]) {
    assert.ok(toolRegistry.has(name), `missing ${name}`);
  }
});

test('wikidata_search builds expected URL and maps results', async () => {
  const { fn, calls } = mockFetch(() =>
    new Response(
      JSON.stringify({
        search: [
          {
            id: 'Q11571',
            label: 'Cristiano Ronaldo',
            description: 'Portuguese footballer',
            url: '//www.wikidata.org/wiki/Q11571',
            aliases: ['CR7'],
          },
          {
            id: 'Q131723',
            label: 'Bitcoin',
            description: 'decentralized digital currency',
            concepturi: 'http://www.wikidata.org/entity/Q131723',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );

  const tool = wikiToolMap.get('wikidata_search')!;
  const res = (await tool.execute({ query: 'Bitcoin', language: 'en', limit: 5 }, { fetch: fn })) as {
    query: string;
    results: Array<{ id: string; label: string; description: string; url: string; aliases: string[] }>;
  };

  assert.equal(calls.length, 1);
  const parsed = new URL(calls[0].url);
  assert.equal(parsed.origin + parsed.pathname, 'https://www.wikidata.org/w/api.php');
  assert.equal(parsed.searchParams.get('action'), 'wbsearchentities');
  assert.equal(parsed.searchParams.get('format'), 'json');
  assert.equal(parsed.searchParams.get('language'), 'en');
  assert.equal(parsed.searchParams.get('limit'), '5');
  assert.equal(parsed.searchParams.get('search'), 'Bitcoin');
  assert.equal(parsed.searchParams.get('type'), 'item');
  assert.equal(calls[0].headers['user-agent'], 'fiber-research/1.0 (https://github.com/fiber)');

  assert.equal(res.query, 'Bitcoin');
  assert.deepEqual(res.results, [
    {
      id: 'Q11571',
      label: 'Cristiano Ronaldo',
      description: 'Portuguese footballer',
      url: 'https://www.wikidata.org/wiki/Q11571',
      aliases: ['CR7'],
    },
    {
      id: 'Q131723',
      label: 'Bitcoin',
      description: 'decentralized digital currency',
      url: 'http://www.wikidata.org/entity/Q131723',
      aliases: [],
    },
  ]);
});

test('wikidata_get_entity validates QID, extracts metadata/claims, and errors on missing entity', async () => {
  const { fn, calls } = mockFetch((url) => {
    if (url.includes('ids=Q999999999')) {
      return new Response(
        JSON.stringify({ entities: { Q999999999: { id: 'Q999999999', missing: '' } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        entities: {
          Q11571: {
            id: 'Q11571',
            labels: { en: { value: 'MicroStrategy' } },
            descriptions: { en: { value: 'American software and bitcoin treasury company' } },
            aliases: { en: [{ value: 'Strategy' }, { value: 'MSTR' }] },
            sitelinks: { enwiki: { title: 'Strategy Inc' } },
            claims: {
              P856: [{ mainsnak: { datavalue: { value: 'https://www.strategy.com' } } }],
              P2002: [{ mainsnak: { datavalue: { value: 'Strategy' } } }],
              P249: [{ mainsnak: { datavalue: { value: 'MSTR' } } }],
            },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  const tool = wikiToolMap.get('wikidata_get_entity')!;

  await assert.rejects(() => tool.execute({ id: 'invalid' }, { fetch: fn }), /Invalid Wikidata QID/);
  await assert.rejects(() => tool.execute({ id: 'P856' }, { fetch: fn }), /Invalid Wikidata QID/);

  const res = await tool.execute({ id: 'q11571' }, { fetch: fn });
  assert.equal(calls.length, 1);
  const parsed = new URL(calls[0].url);
  assert.equal(parsed.searchParams.get('action'), 'wbgetentities');
  assert.equal(parsed.searchParams.get('ids'), 'Q11571');
  assert.equal(parsed.searchParams.get('sitefilter'), 'enwiki');

  assert.deepEqual(res, {
    id: 'Q11571',
    label: 'MicroStrategy',
    description: 'American software and bitcoin treasury company',
    aliases: ['Strategy', 'MSTR'],
    wikipedia_title: 'Strategy Inc',
    wikipedia_url: 'https://en.wikipedia.org/wiki/Strategy_Inc',
    website: 'https://www.strategy.com',
    x_handle: 'Strategy',
    ticker: 'MSTR',
    wikidata_url: 'https://www.wikidata.org/wiki/Q11571',
  });

  await assert.rejects(() => tool.execute({ id: 'Q999999999' }, { fetch: fn }), /not found/i);
});

test('wikipedia_summary returns extract and URL, validates language, and errors on missing page', async () => {
  const { fn, calls } = mockFetch((url) => {
    if (url.includes('Missing_Page')) {
      return new Response(
        JSON.stringify({ query: { pages: { '-1': { title: 'Missing Page', missing: '' } } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        query: {
          pages: {
            '42': {
              pageid: 42,
              title: 'Solana (blockchain platform)',
              extract: 'Solana is a public blockchain platform with smart contract functionality.',
            },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  const tool = wikiToolMap.get('wikipedia_summary')!;

  await assert.rejects(() => tool.execute({ title: 'Solana', language: 'en-US' }, { fetch: fn }), /Invalid language/);
  await assert.rejects(() => tool.execute({ title: 'Solana', language: '123' }, { fetch: fn }), /Invalid language/);

  const res = await tool.execute({ title: 'Solana', language: 'fr' }, { fetch: fn });
  assert.equal(calls.length, 1);
  const parsed = new URL(calls[0].url);
  assert.equal(parsed.hostname, 'fr.wikipedia.org');
  assert.equal(parsed.searchParams.get('prop'), 'extracts');
  assert.equal(parsed.searchParams.get('exintro'), '1');
  assert.equal(parsed.searchParams.get('explaintext'), '1');
  assert.equal(parsed.searchParams.get('redirects'), '1');

  assert.deepEqual(res, {
    title: 'Solana (blockchain platform)',
    pageid: 42,
    extract: 'Solana is a public blockchain platform with smart contract functionality.',
    url: 'https://fr.wikipedia.org/wiki/Solana_(blockchain_platform)',
  });

  await assert.rejects(() => tool.execute({ title: 'Missing_Page' }, { fetch: fn }), /not found/i);
});

test('fetch_article_text extracts title, og:image, and article paragraphs and enforces max_chars', async () => {
  const p1 = 'Solana validators approved the Alpenglow consensus upgrade after months of testing across devnet and testnet environments.';
  const p2 = 'The upgrade reduces finality latency to roughly 150 milliseconds while replacing Tower BFT with Votor and Rotor components.';
  const html = `<!doctype html>
    <html>
      <head>
        <title>Solana Approves Alpenglow &amp; Upgrade</title>
        <meta property="og:image" content="https://cdn.example.com/hero.jpg" />
      </head>
      <body>
        <nav><p>Navigation links that should be ignored even if long enough to exceed sixty characters.</p></nav>
        <article>
          <p>Short byline</p>
          <p>${p1}</p>
          <p>${p2}</p>
        </article>
      </body>
    </html>`;

  const { fn } = mockFetch(() =>
    new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
  );

  const tool = webToolMap.get('fetch_article_text')!;
  const full = (await tool.execute({ url: 'https://news.example.com/alpenglow' }, { fetch: fn })) as {
    url: string;
    title: string;
    image: string;
    text: string;
    paragraph_count: number;
    truncated: boolean;
  };
  assert.equal(full.url, 'https://news.example.com/alpenglow');
  assert.equal(full.title, 'Solana Approves Alpenglow & Upgrade');
  assert.equal(full.image, 'https://cdn.example.com/hero.jpg');
  assert.equal(full.paragraph_count, 2);
  assert.equal(full.truncated, false);
  assert.equal(full.text, `${p1}\n\n${p2}`);

  const longParagraph = 'A'.repeat(600);
  const longHtml = `<html><body><article><p>${longParagraph}</p></article></body></html>`;
  const { fn: longFn } = mockFetch(() =>
    new Response(longHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
  );
  const capped = (await tool.execute(
    { url: 'https://news.example.com/long', max_chars: 500 },
    { fetch: longFn },
  )) as { text: string; truncated: boolean };
  assert.equal(capped.text.length, 500);
  assert.equal(capped.truncated, true);
});

test('fetch_article_text rejects non-HTML content types and private/localhost URLs', async () => {
  const { fn: pdfFn } = mockFetch(() =>
    new Response('%PDF-1.7', { status: 200, headers: { 'content-type': 'application/pdf' } }),
  );
  const tool = webToolMap.get('fetch_article_text')!;

  await assert.rejects(
    () => tool.execute({ url: 'https://news.example.com/report.pdf' }, { fetch: pdfFn }),
    /Unsupported content-type/,
  );

  const { fn: shouldNotRun, calls } = mockFetch(() => new Response('ok', { status: 200 }));
  for (const blocked of [
    'http://127.0.0.1/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:8080/',
    'http://10.0.0.5/internal',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://[::1]/',
    'http://db.internal/',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => tool.execute({ url: blocked }, { fetch: shouldNotRun }));
  }
  assert.equal(calls.length, 0);
});

test('sec_fetch_filing sends SEC User-Agent, strips HTML, handles JSON, and rejects non-sec.gov hosts', async () => {
  const { fn, calls } = mockFetch((url) => {
    if (url.endsWith('.json')) {
      return new Response(
        JSON.stringify({ cik: '0001050446', name: 'MicroStrategy Inc', filings: { recent: { form: ['8-K'] } } }, null, 2),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      '<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Form 8-K</h1><p>Acquired 1,000 BTC.</p></body></html>',
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  });

  const tool = webToolMap.get('sec_fetch_filing')!;

  const htmlRes = (await tool.execute(
    { url: 'https://www.sec.gov/Archives/edgar/data/1050446/0001/form8k.htm' },
    { fetch: fn },
  )) as { url: string; content_type: string; text: string; truncated: boolean };
  assert.equal(calls[0].headers['user-agent'], 'FiberResearch/1.0 (contact@fiber.research)');
  assert.equal(htmlRes.text, 'Form 8-K Acquired 1,000 BTC.');
  assert.equal(htmlRes.truncated, false);

  const jsonRes = (await tool.execute(
    { url: 'https://data.sec.gov/submissions/CIK0001050446.json' },
    { fetch: fn },
  )) as { url: string; content_type: string; text: string; truncated: boolean };
  assert.equal(
    jsonRes.text,
    '{"cik":"0001050446","name":"MicroStrategy Inc","filings":{"recent":{"form":["8-K"]}}}',
  );
  assert.equal(jsonRes.truncated, false);

  await assert.rejects(
    () => tool.execute({ url: 'https://evil-sec.gov/filing.htm' }, { fetch: fn }),
    /sec\.gov/,
  );
  await assert.rejects(
    () => tool.execute({ url: 'http://www.sec.gov/filing.htm' }, { fetch: fn }),
    /https/,
  );
});
