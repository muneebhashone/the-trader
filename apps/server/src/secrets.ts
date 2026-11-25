/**
 * Load optional feed credentials (OANDA_TOKEN, ALPACA_*, TV_SESSION/TV_SIGNATURE) from Infisical when they are not already in the
 * environment (.env or `infisical run`). Secrets stay in memory only; nothing is written to disk or logged.
 * Project comes from .infisical.json at the repo root; env from INFISICAL_ENV (default: dev).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.ts';

const KEYS = ['OANDA_TOKEN', 'OANDA_ENV', 'ALPACA_KEY_ID', 'ALPACA_SECRET', 'TV_SESSION', 'TV_SIGNATURE'];
/** accepted alternative names in Infisical → the name the app reads */
const ALIASES: Record<string, string> = {
  ALPACA_KEY: 'ALPACA_KEY_ID',
  APCA_API_KEY_ID: 'ALPACA_KEY_ID',
  APCA_API_SECRET_KEY: 'ALPACA_SECRET',
  TRADINGVIEW_SESSION: 'TV_SESSION',
  TRADINGVIEW_SIGNATURE: 'TV_SIGNATURE',
};

/** TradingView account cookies from the environment, if set (anonymous access works without them). */
export function tradingViewCredentials(): { session: string; signature?: string } | undefined {
  const session = process.env.TV_SESSION?.trim();
  return session ? { session, signature: process.env.TV_SIGNATURE?.trim() || undefined } : undefined;
}

export function loadInfisicalSecrets(log: (m: string) => void = () => {}): string[] {
  if (process.env.TRADER_NO_INFISICAL) return [];
  const cfgPath = path.join(ROOT, '.infisical.json');
  if (!fs.existsSync(cfgPath)) return [];
  const missing = KEYS.filter((k) => !process.env[k]);
  if (!missing.length) return [];
  let projectId: string;
  try {
    projectId = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).workspaceId;
  } catch {
    return [];
  }
  const env = process.env.INFISICAL_ENV ?? 'dev';
  let raw: string;
  try {
    raw = execFileSync('infisical', ['secrets', '--projectId', projectId, '--env', env, '--silent', '-o', 'json'], {
      cwd: ROOT,
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
  } catch (e) {
    const msg = String((e as any)?.stderr ?? (e as Error).message ?? e);
    const reason = /Message: ([^\n]+)/.exec(msg)?.[1] ?? (/ENOENT/.test(msg) ? 'infisical CLI not installed' : msg.split('\n')[0]);
    log(`[secrets] infisical unavailable (${reason}); using .env / defaults`);
    return [];
  }
  const loaded: string[] = [];
  try {
    for (const s of JSON.parse(raw) as { secretKey: string; secretValue: string }[]) {
      const key = ALIASES[s.secretKey] ?? s.secretKey;
      if (missing.includes(key) && s.secretValue && !process.env[key]) {
        process.env[key] = s.secretValue;
        loaded.push(key);
      }
    }
  } catch {
    log('[secrets] could not parse infisical output');
  }
  if (loaded.length) log(`[secrets] loaded from infisical (${env}): ${loaded.join(', ')}`);
  return loaded;
}
