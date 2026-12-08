export * from './types.ts';
export * from './coingecko.ts';
export * from './mcp-server.ts';

import { coingeckoTools } from './coingecko.ts';
import type { AgentTool } from './types.ts';

export const allTools: readonly AgentTool[] = [...coingeckoTools];
export const toolRegistry: Map<string, AgentTool> = new Map(allTools.map((t) => [t.name, t]));
