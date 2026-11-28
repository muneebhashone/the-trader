#!/usr/bin/env node
/**
 * trader-mcp: The Trader as an MCP server over stdio.
 *   claude mcp add trader -- npm run -s mcp   (or see .mcp.json in the repo root)
 * The Trader server must be running (npm run dev / npm start); every tool says so when it isn't.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerTools } from './tools.ts';

const server = new McpServer(
  { name: 'trader', version: '0.1.0' },
  {
    instructions: [
      'The Trader: a local paper-trading desk with real market data. All execution here is paper; nothing reaches a real broker from these tools.',
      'Every result has a `provenance` block: cite its sources and as-of time, and say so when a spread is synthetic, a feed is delayed or a quote is stale.',
      'New orders are two-step: exec_preview, show the trader, then exec_place with the token. Report deflated / out-of-sample research numbers, never the in-sample best alone.',
    ].join(' '),
  },
);
registerTools(server);
await server.connect(new StdioServerTransport());
