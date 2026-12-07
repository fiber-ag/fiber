import { test } from 'node:test';
import assert from 'node:assert/strict';
import { childEnv } from '../src/llm.ts';

test('the claude child env drops ANTHROPIC_API_KEY and keeps the OAuth token', () => {
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't', PATH: '/bin' }), {
    CLAUDE_CODE_OAUTH_TOKEN: 't',
    PATH: '/bin',
  });
});

test('a request without thinking sets MAX_THINKING_TOKENS=0 for the child', () => {
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'k', PATH: '/bin' }, false), { PATH: '/bin', MAX_THINKING_TOKENS: '0' });
  assert.deepEqual(childEnv({ PATH: '/bin' }, true), { PATH: '/bin' });
});

test('the HTTP path asks the Messages API for schema-constrained JSON on the pinned model id', async () => {
  const { buildRequest } = await import('../src/llm.ts');
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  assert.deepEqual(buildRequest({ system: 'sys', schema, user: 'hi' }), {
    model: 'claude-sonnet-5-5',
    max_tokens: 16000,
    system: 'sys',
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
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'sk-ant-oat01-x', PATH: '/bin' }), { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x' });
  assert.deepEqual(childEnv({ ANTHROPIC_API_KEY: 'sk-ant-oat01-x', CLAUDE_CODE_OAUTH_TOKEN: 't' }), { CLAUDE_CODE_OAUTH_TOKEN: 't' });
});
