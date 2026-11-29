import { ProviderError } from './provider.ts';

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export async function getJson<T = unknown>(url: string, opts: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers ?? {}) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12000),
    });
  } catch (e) {
    throw new ProviderError(`Network error: ${(e as Error).message}`, true);
  }
  if (res.status === 451 || res.status === 403) throw new ProviderError(`HTTP ${res.status} (region blocked?)`, true);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ProviderError(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export function num(v: unknown): number {
  return typeof v === 'number' ? v : Number(v);
}
