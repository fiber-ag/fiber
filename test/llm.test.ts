import { test } from 'node:test';
import assert from 'node:assert/strict';
import { childEnv } from '../src/llm.ts';

const CACHE_ENV = { FORCE_PROMPT_CACHING_5M: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

test('the claude child env drops ANTHROPIC_API_KEY, keeps the OAuth token and asks for the 5 min cache', () => {
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', PATH: '/bin' }), {
    CLAUDE_CODE_OAUTH_TOKEN: 't',
    PATH: '/bin',
    ...CACHE_ENV,
  });
});

test('a request without thinking sets MAX_THINKING_TOKENS=0 for the child', () => {
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'k', PATH: '/bin' }, false), { PATH: '/bin', ...CACHE_ENV, MAX_THINKING_TOKENS: '0' });
  assert.deepEqual(childEnv({ PATH: '/bin' }, true), { PATH: '/bin', ...CACHE_ENV });
});

test('the HTTP path asks the Messages API for schema-constrained JSON on the pinned model id', async () => {
  const { buildRequest } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  assert.deepEqual(buildRequest({ system: 'sys', schema, user: 'hi' }), {
    model: 'claude-sonnet-5-5',
    max_tokens: 16000,
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
    output_config: { format: { type: 'json_schema', schema } },
  });
  // Sonnet 5.5 rejects thinking "disabled"; between_tools is its thinking-off mode. Haiku 5.5 accepts disabled.
  assert.deepEqual(buildRequest({ system: 's', schema, user: 'u', thinking: false }).thinking, { type: 'between_tools' });
  const haiku = buildRequest({ system: 's', schema, user: 'u', model: 'haiku', thinking: false });
  assert.equal(haiku.model, 'claude-haiku-5-5');
  assert.deepEqual(haiku.thinking, { type: 'disabled' });
});

test('an HTTP response becomes the same output and meta shape as the CLI path, with cost from token prices', async () => {
  const { parseResponse } = await import('../src/llm.ts');
  const r = parseResponse(
    {
      model: 'claude-sonnet-5-5',
      stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"ok":true}' }],
      usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000_000 },
    },
    1234,
  );
  assert.deepEqual(r.output, { ok: true });
  assert.deepEqual(r.meta, {
    model: 'claude-sonnet-5-5',
    duration_ms: 1234,
    usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000_000 },
    cost_usd: 2 + 1 + 0.1,
    error: null,
  });
});

test('a refusal or truncated HTTP response throws with its meta attached', async () => {
  const { parseResponse } = await import('../src/llm.ts');
  const res = { model: 'claude-haiku-5-5', stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"ok":' }], usage: { input_tokens: 10, output_tokens: 5 } };
  assert.throws(() => parseResponse(res, 5), (err: Error & { meta?: { model: string } }) => /max_tokens/.test(err.message) && err.meta?.model === 'claude-haiku-5-5');
});

test('the HTTP path sends schemas without constraints structured outputs reject', async () => {
  const { buildRequest } = await import('../src/llm.ts');
  const { buildSchema } = await import('../src/prompt.ts');
  const sent = JSON.stringify(buildRequest({ system: 's', schema: buildSchema(['cg:solana']), user: 'u' }).output_config);
  for (const key of ['minLength', 'maxLength']) assert.ok(!sent.includes(`"${key}"`), key);
  assert.ok(sent.includes('"minItems":1') && sent.includes('"enum":["cg:solana"]'));
});

test('childEnv hands an OAuth token in ANTHROPIC_API_KEY to the CLI', () => {
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'sk-ant-oat01-x', PATH: '/bin' }), { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x', ...CACHE_ENV });
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'sk-ant-oat01-x', CLAUDE_CODE_OAUTH_TOKEN: 't' }), { CLAUDE_CODE_OAUTH_TOKEN: 't', ...CACHE_ENV });
});

test('buildRequest includes Anthropic tools only when provided', async () => {
  const { buildRequest } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  const tool = {
    name: 'sample_tool',
    description: 'Sample tool',
    input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    execute: async () => ({}),
  };

  assert.equal('tools' in buildRequest({ system: 's', schema, user: 'u', tools: [] }), false);
  const withTools = buildRequest({ system: 's', schema, user: 'u', tools: [tool] });
  assert.deepEqual(withTools.tools, [
    { name: 'sample_tool', description: 'Sample tool', input_schema: tool.input_schema },
  ]);
});

test('buildCliArgs stays unchanged without tools and wires inline MCP config with tools', async () => {
  const { buildCliArgs } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };

  const withoutTools = buildCliArgs({ system: 'sys', schema, user: 'hi' });
  assert.equal(withoutTools.includes('--mcp-config'), false);
  assert.equal(withoutTools.includes('--allowedTools'), false);
  assert.equal(withoutTools.includes('hi'), false);
  assert.equal(withoutTools.at(-2), '--json-schema');

  const saved = { ...process.env };
  try {
    process.env.COINGECKO_API_KEY = 'cg-key';
    process.env.COINGECKO_API_PLAN = 'pro';
    const withTools = buildCliArgs({
      system: 'sys',
      schema,
      user: 'hi',
      tools: [
        { name: 'coingecko_simple_price', description: 'price', input_schema: { type: 'object' }, execute: async () => ({}) },
      ],
    });
    const mcpIdx = withTools.indexOf('--mcp-config');
    assert.ok(mcpIdx >= 0);
    const cfg = JSON.parse(withTools[mcpIdx + 1]);
    assert.equal(cfg.mcpServers.fiber.command, process.execPath);
    assert.ok(cfg.mcpServers.fiber.args[0].endsWith('/src/tools/mcp-server.ts'));
    assert.equal(cfg.mcpServers.fiber.env.FIBER_MCP_TOOLS, 'coingecko_simple_price');
    assert.equal(cfg.mcpServers.fiber.env.COINGECKO_API_KEY, 'cg-key');
    assert.equal(cfg.mcpServers.fiber.env.COINGECKO_API_PLAN, 'pro');
    assert.equal(withTools[withTools.indexOf('--allowedTools') + 1], 'mcp__fiber__*');
    assert.equal(withTools[withTools.indexOf('--tools') + 1], '');
  } finally {
    process.env = saved;
  }
});

test('buildCliArgs enables WebSearch only when asked', async () => {
  const { buildCliArgs, buildRequest } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const off = buildCliArgs({ system: 'sys', schema, user: 'hi' });
  assert.equal(off[off.indexOf('--tools') + 1], '');
  assert.equal(off.includes('--allowedTools'), false);
  assert.equal(off.includes('hi'), false);
  const on = buildCliArgs({ system: 'sys', schema, user: 'hi', webSearch: true });
  assert.equal(on[on.indexOf('--tools') + 1], 'WebSearch');
  assert.equal(on[on.indexOf('--allowedTools') + 1], 'WebSearch');
  const tool = { name: 'fetch_article_text', description: 'd', input_schema: { type: 'object' }, execute: async () => ({}) };
  const both = buildCliArgs({ system: 'sys', schema, user: 'hi', webSearch: true, tools: [tool] });
  assert.deepEqual(both[both.indexOf('--allowedTools') + 1].split(','), ['mcp__fiber__*', 'WebSearch']);
  assert.equal((buildRequest({ system: 'sys', schema, user: 'hi' }) as any).tools, undefined);
  assert.deepEqual((buildRequest({ system: 'sys', schema, user: 'hi', webSearch: true, tools: [tool] }) as any).tools.map((t: any) => t.name), ['fetch_article_text', 'web_search']);
  assert.deepEqual((buildRequest({ system: 'sys', schema, user: 'hi', webSearch: true }) as any).tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]);
});

test('buildCliArgs never places a 300 KB user message in argv', async () => {
  const { buildCliArgs } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const huge = 'x'.repeat(300_000);
  const args = buildCliArgs({ system: 'sys', schema, user: huge });
  assert.equal(args.includes(huge), false);
  assert.ok(args.every((a) => !a.includes(huge) && a.length < 10_000));
});

test('runApi resumes a paused web search turn and reads the answer after the search results', async () => {
  const { runApi } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const search = [
    { type: 'text', text: 'Let me search.' },
    { type: 'server_tool_use', id: 'st_1', name: 'web_search', input: { query: 'firedancer' } },
    { type: 'web_search_tool_result', tool_use_id: 'st_1', content: [] },
  ];
  const bodies: any[] = [];
  const replies = [
    { model: 'claude-sonnet-5-5', stop_reason: 'pause_turn', content: search, usage: { input_tokens: 10, output_tokens: 1 } },
    { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [...search, { type: 'text', text: '{"ok":true}' }], usage: { input_tokens: 10, output_tokens: 1 } },
  ];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(replies[bodies.length - 1]), { status: 200 });
  }) as typeof fetch;
  const r = await runApi({ system: 'sys', schema, user: 'hi', webSearch: true }, 'k', fetchImpl);
  assert.deepEqual(r.output, { ok: true });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].messages.at(-1), { role: 'assistant', content: search });
  assert.equal(bodies[0].tools[0].type, 'web_search_20250305');
});

test('runApi cost includes server-side web searches at $10 per 1,000', async () => {
  const { runApi } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const replies = [
    { model: 'claude-sonnet-5-5', stop_reason: 'pause_turn', content: [], usage: { input_tokens: 10, output_tokens: 1, server_tool_use: { web_search_requests: 1 } } },
    { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }], usage: { input_tokens: 10, output_tokens: 1, server_tool_use: { web_search_requests: 2 } } },
  ];
  let n = 0;
  const fetchImpl = (async () => new Response(JSON.stringify(replies[n++]), { status: 200 })) as unknown as typeof fetch;
  const r = await runApi({ system: 'sys', schema, user: 'hi', webSearch: true }, 'k', fetchImpl);
  // Tokens: (20 in * $2 + 2 out * $10) / 1e6; searches: 3 * $0.01.
  assert.ok(Math.abs((r.meta.cost_usd ?? 0) - (60 / 1e6 + 0.03)) < 1e-12, String(r.meta.cost_usd));
});

test('runApi merges repeated paused turns into one assistant message', async () => {
  const { runApi } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const block = (n: number) => [
    { type: 'server_tool_use', id: `st_${n}`, name: 'web_search', input: { query: `q${n}` } },
    { type: 'web_search_tool_result', tool_use_id: `st_${n}`, content: [] },
  ];
  const usage = { input_tokens: 1, output_tokens: 1 };
  const replies = [
    { model: 'claude-sonnet-5-5', stop_reason: 'pause_turn', content: block(1), usage },
    { model: 'claude-sonnet-5-5', stop_reason: 'pause_turn', content: block(2), usage },
    { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"ok":true}' }], usage },
  ];
  const bodies: any[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(replies[bodies.length - 1]), { status: 200 });
  }) as typeof fetch;
  const r = await runApi({ system: 'sys', schema, user: 'hi', webSearch: true }, 'k', fetchImpl);
  assert.deepEqual(r.output, { ok: true });
  assert.equal(bodies.length, 3);
  for (const b of bodies) {
    const roles = b.messages.map((m: any) => m.role);
    assert.ok(roles.every((role: string, i: number) => i === 0 || role !== roles[i - 1]), `roles alternate: ${roles}`);
  }
  assert.deepEqual(bodies[2].messages.map((m: any) => m.role), ['user', 'assistant']);
  assert.deepEqual(bodies[2].messages[1].content, [...block(1), ...block(2)]);
});

test('runClaude executes multi-turn HTTP tool_use loops, handles tool errors, and enforces maxToolTurns', async () => {
  const { runClaude } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { price: { type: 'number' } }, required: ['price'] };
  const tools = [
    {
      name: 'get_price',
      description: 'Get price',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      async execute(input: Record<string, unknown>) {
        if (input.id === 'bad') throw new Error('coin not found');
        return { usd: 150 };
      },
    },
  ];

  const savedKey = process.env.ANTHROPIC_API_KEY;
  const savedFetch = globalThis.fetch;
  try {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api-test';
    const sentBodies: any[] = [];
    let callNum = 0;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      callNum++;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            model: 'claude-sonnet-5-5',
            stop_reason: 'tool_use',
            content: [
              { type: 'tool_use', id: 'tu_1', name: 'get_price', input: { id: 'solana' } },
              { type: 'tool_use', id: 'tu_2', name: 'get_price', input: { id: 'bad' } },
            ],
            usage: { input_tokens: 1_000_000, output_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'claude-sonnet-5-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"price":150}' }],
          usage: { input_tokens: 500_000, output_tokens: 50_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof globalThis.fetch;

    const res = await runClaude({ system: 'sys', schema, user: 'price?', tools });
    assert.deepEqual(res.output, { price: 150 });
    assert.equal(res.meta.error, null);
    assert.deepEqual(res.meta.usage, {
      input_tokens: 1_500_000,
      output_tokens: 150_000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    assert.equal(res.meta.cost_usd, 3 + 1.5);
    assert.equal(res.meta.tool_calls?.length, 2);
    assert.equal(res.meta.tool_calls?.[0].id, 'tu_1');
    assert.deepEqual(res.meta.tool_calls?.[0].output, { usd: 150 });
    assert.equal(res.meta.tool_calls?.[1].id, 'tu_2');
    assert.equal(res.meta.tool_calls?.[1].error, 'coin not found');

    assert.equal(sentBodies.length, 2);
    const toolResultMsg = sentBodies[1].messages[2];
    assert.equal(toolResultMsg.role, 'user');
    assert.deepEqual(toolResultMsg.content, [
      { type: 'tool_result', tool_use_id: 'tu_1', content: '{"usd":150}' },
      { type: 'tool_result', tool_use_id: 'tu_2', content: 'coin not found', is_error: true },
    ]);

    // Guard against infinite tool_use loops when maxToolTurns is exceeded.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          model: 'claude-sonnet-5-5',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu_loop', name: 'get_price', input: { id: 'solana' } }],
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof globalThis.fetch;

    const guarded = await runClaude({ system: 'sys', schema, user: 'loop?', tools, maxToolTurns: 1 });
    assert.equal(guarded.output, null);
    assert.match(guarded.meta.error ?? '', /exceeded maxToolTurns \(1\)/);
    assert.equal(guarded.meta.tool_calls?.length, 1);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = savedKey;
  }
});
