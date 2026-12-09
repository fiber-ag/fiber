import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleMcpMessage } from '../src/tools/mcp-server.ts';
import type { AgentTool } from '../src/tools/types.ts';

const echoTool: AgentTool = {
  name: 'echo',
  description: 'Echoes the provided text.',
  input_schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  async execute(input) {
    if (input.fail) throw new Error('boom');
    return { echoed: input.text };
  },
};

test('handleMcpMessage handles initialize, notifications/initialized, ping, and tools/list', async () => {
  const init = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, [echoTool], {});
  assert.deepEqual(init, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fiber-tools', version: '1.0.0' },
    },
  });

  const notif = await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, [echoTool], {});
  assert.equal(notif, null);

  const ping = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, [echoTool], {});
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 2, result: {} });

  const list = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, [echoTool], {});
  assert.deepEqual(list, {
    jsonrpc: '2.0',
    id: 3,
    result: {
      tools: [
        {
          name: 'echo',
          description: 'Echoes the provided text.',
          inputSchema: echoTool.input_schema,
        },
      ],
    },
  });
});

test('handleMcpMessage handles tools/call success, tool error with isError, and unknown methods', async () => {
  const ok = await handleMcpMessage(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello' } } },
    [echoTool],
    {},
  );
  assert.deepEqual(ok, {
    jsonrpc: '2.0',
    id: 4,
    result: {
      content: [{ type: 'text', text: '{"echoed":"hello"}' }],
      isError: false,
    },
  });

  const err = await handleMcpMessage(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo', arguments: { fail: true } } },
    [echoTool],
    {},
  );
  assert.deepEqual(err, {
    jsonrpc: '2.0',
    id: 5,
    result: {
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    },
  });

  const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 6, method: 'resources/list' }, [echoTool], {});
  assert.equal((unknown as any).error.code, -32601);
  assert.equal((unknown as any).id, 6);
});

test('the server starts as its own process and lists the selected tools', async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [new URL('../src/tools/mcp-server.ts', import.meta.url).pathname], {
    env: { ...process.env, FIBER_MCP_TOOLS: 'fetch_article_text', DATABASE_URL: '' },
  });
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  child.stdin.end();
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out.trim().split('\n')[0]).result.tools.map((t: { name: string }) => t.name), ['fetch_article_text']);
});
