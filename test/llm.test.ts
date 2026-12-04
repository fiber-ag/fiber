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
