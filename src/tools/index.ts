export * from './types.ts';
export * from './coingecko.ts';
export * from './wiki.ts';
export * from './web.ts';
export * from './mcp-server.ts';

import { coingeckoTools } from './coingecko.ts';
import { wikiTools } from './wiki.ts';
import { webTools } from './web.ts';
import type { AgentTool } from './types.ts';

export const allTools: readonly AgentTool[] = [...coingeckoTools, ...wikiTools, ...webTools];
export const toolRegistry: Map<string, AgentTool> = new Map(allTools.map((t) => [t.name, t]));
