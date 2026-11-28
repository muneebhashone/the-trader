/**
 * Load optional feed credentials (OANDA_TOKEN, ALPACA_*, TV_SESSION/TV_SIGNATURE) from Infisical via the official SDK
 * (@infisical/sdk) when they are not already in the environment (.env). Secrets stay in memory only; nothing is written
 * to disk or logged.
 *
 * Auth, in order:
 *   1. a Machine Identity with Universal Auth: INFISICAL_CLIENT_ID, INFISICAL_CLIENT_SECRET in .env
 *   2. otherwise the Infisical CLI's own login (`infisical login` once on this machine), via `infisical export`.
 *      No prompt is ever shown; if the CLI is missing or logged out, Infisical is skipped.
 *   INFISICAL_ENV      (default: dev)
 *   INFISICAL_SITE_URL (default: https://app.infisical.com)
 *   INFISICAL_PROJECT_ID (default: workspaceId from .infisical.json)
 * TRADER_NO_INFISICAL=1 disables it entirely.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.ts';

const KEYS = ['OANDA_TOKEN', 'OANDA_ENV', 'ALPACA_KEY_ID', 'ALPACA_SECRET', 'ALPACA_ENV', 'TV_SESSION', 'TV_SIGNATURE'];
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

function projectId(): string | undefined {
  if (process.env.INFISICAL_PROJECT_ID) return process.env.INFISICAL_PROJECT_ID;
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, '.infisical.json'), 'utf8')).workspaceId;
  } catch {
    return undefined;
  }
}

/**
 * Fetch secrets from Infisical and fill in any feed keys missing from process.env.
 * `override: true` replaces values previously loaded from Infisical (used for periodic re-sync); .env values always win.
 */
const fromInfisical = new Set<string>();
export async function loadInfisicalSecrets(
  log: (m: string) => void = () => {},
  { override = false }: { override?: boolean } = {},
): Promise<string[]> {
  if (process.env.TRADER_NO_INFISICAL) return [];
  const clientId = process.env.INFISICAL_CLIENT_ID?.trim();
  const clientSecret = process.env.INFISICAL_CLIENT_SECRET?.trim();
  const wanted = KEYS.filter((k) => !process.env[k] || (override && fromInfisical.has(k)));
  if (!wanted.length) return [];
  const project = projectId();
  if (!project) {
    log('[secrets] no Infisical project id (INFISICAL_PROJECT_ID or .infisical.json); using .env / defaults');
    return [];
  }
  const env = process.env.INFISICAL_ENV ?? 'dev';
  let secrets: { secretKey: string; secretValue: string }[];
  if (!clientId || !clientSecret) {
    const viaCli = await fromCli(env, project);
    if (!viaCli) return [];
    secrets = viaCli;
  } else try {
    const { InfisicalSDK } = await import('@infisical/sdk');
    const client = new InfisicalSDK({ siteUrl: process.env.INFISICAL_SITE_URL || 'https://app.infisical.com' });
    await client.auth().universalAuth.login({ clientId, clientSecret });
    secrets = await client.secrets().listSecretsWithImports({
      environment: env,
      projectId: project,
      secretPath: '/',
      expandSecretReferences: true,
    });
  } catch (e) {
    log(`[secrets] infisical unavailable (${(e as Error)?.message?.split('\n')[0] ?? e}); using .env / defaults`);
    return [];
  }
  const loaded: string[] = [];
  for (const s of secrets) {
    // ALPACA_ENDPOINT=https://api.alpaca.markets marks live keys; anything else is paper
    if (s.secretKey === 'ALPACA_ENDPOINT' && s.secretValue && wanted.includes('ALPACA_ENV') && !process.env.ALPACA_ENV) {
      process.env.ALPACA_ENV = /paper/.test(s.secretValue) ? 'paper' : 'live';
      fromInfisical.add('ALPACA_ENV');
      continue;
    }
    const key = ALIASES[s.secretKey] ?? s.secretKey;
    if (wanted.includes(key) && s.secretValue && process.env[key] !== s.secretValue) {
      process.env[key] = s.secretValue;
      fromInfisical.add(key);
      loaded.push(key);
    }
  }
  if (loaded.length) log(`[secrets] loaded from infisical (${env}): ${loaded.join(', ')}`);
  return loaded;
}

/** Secrets via the Infisical CLI's existing login. Never prompts; returns null when unavailable. */
function fromCli(env: string, project: string): Promise<{ secretKey: string; secretValue: string }[] | null> {
  return new Promise((resolve) => {
    execFile(
      'infisical',
      ['export', `--env=${env}`, '--format=json', `--projectId=${project}`, '--silent'],
      { timeout: 20000, windowsHide: true, env: { ...process.env, INFISICAL_DISABLE_UPDATE_CHECK: 'true' } },
      (err, stdout) => {
        if (err && !stdout) return resolve(null);
        // the CLI may print a cache warning before the JSON
        const i = stdout.indexOf('[');
        if (i < 0) return resolve(null);
        try {
          const rows = JSON.parse(stdout.slice(i)) as { key: string; value: string }[];
          resolve(rows.map((r) => ({ secretKey: r.key, secretValue: r.value })));
        } catch {
          resolve(null);
        }
      },
    );
  });
}
