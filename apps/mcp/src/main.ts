#!/usr/bin/env node
/**
 * trader-mcp: The Trader as an MCP server over stdio.
 *   claude mcp add trader -- npm run -s mcp   (or see .mcp.json in the repo root)
 * The Trader server must be running (npm run dev / npm start); every tool says so when it isn't.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { TraderApi } from './api.ts';
import { ConfirmStore } from './confirm.ts';
import { coachDeskDir, ensureCoachDesk, resolveDataRoot } from './desk-files.ts';
import { type PendingExec, registerTools } from './tools.ts';

/** bridge/desk/: pending confirmations (read by the PreToolUse hook) and the log of orders placed through Claude.
 *  TRADER_ROOT, else CLAUDE_PLUGIN_DATA, else this repo when the working directory is this repo, else ~/.the-trader.
 *  The coach desk under that root is separate; desk_snapshot asks the server to score it. */
const { root: ROOT_DIR } = resolveDataRoot();
const DESK = path.join(ROOT_DIR, 'bridge', 'desk');
fs.mkdirSync(DESK, { recursive: true });
// Coach memory stays in the repository desk when that folder already exists. A fresh plugin data dir gets bridge/desk.
ensureCoachDesk(coachDeskDir(ROOT_DIR));
const write = (file: string, data: string) => {
  try {
    fs.writeFileSync(path.join(DESK, file), data);
  } catch {
    /* the desk files are a convenience; never fail a tool over them */
  }
};
const store = new ConfirmStore<PendingExec>(120, undefined, (pending) =>
  write('pending.json', JSON.stringify(pending.map((p) => ({ token: p.token, summary: p.summary, expiresAt: p.expiresAt })), null, 2)),
);
const logOrder = (entry: Record<string, unknown>) => {
  try {
    fs.appendFileSync(path.join(DESK, 'orders.jsonl'), `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
  } catch {
    /* ignore */
  }
};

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
registerTools(server, new TraderApi(), store, logOrder);
await server.connect(new StdioServerTransport());
