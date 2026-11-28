/**
 * A small client for the running Trader server (http://127.0.0.1:4317). The MCP server holds no trading state of
 * its own: accounts, quotes and the broker live in the server process, so the app, the CLI and Claude always see
 * the same book.
 */
export class TraderOffline extends Error {}
export class TraderHttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Query = Record<string, string | number | boolean | undefined | null>;

export class TraderApi {
  constructor(
    public base = process.env.TRADER_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4317}`,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string, query?: Query) {
    const u = new URL(path.startsWith('/') ? path : `/api/${path}`, this.base);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    return u.toString();
  }

  async raw(method: string, path: string, opts: { query?: Query; body?: unknown; timeoutMs?: number } = {}): Promise<Response> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 60_000);
    try {
      const res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctl.signal,
      });
      if (!res.ok) {
        let msg = `${res.status} ${res.statusText}`;
        try {
          const j: any = await res.json();
          msg = j?.error ?? j?.message ?? msg;
        } catch {
          /* not JSON */
        }
        throw new TraderHttpError(res.status, msg);
      }
      return res;
    } catch (e) {
      if (e instanceof TraderHttpError) throw e;
      const err = e as Error & { cause?: { code?: string } };
      if (err.name === 'AbortError') throw new TraderOffline(`The Trader server did not answer ${method} ${path} in time.`);
      if (err.cause?.code === 'ECONNREFUSED' || /fetch failed|ECONNREFUSED/.test(err.message))
        throw new TraderOffline(`The Trader server is not running at ${this.base}. Start it with \`npm run dev\` (or \`npm start\`) in the repo, then retry.`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async json<T = any>(method: string, path: string, opts: { query?: Query; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const res = await this.raw(method, path, opts);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  get = <T = any>(path: string, query?: Query, timeoutMs?: number) => this.json<T>('GET', path, { query, timeoutMs });
  post = <T = any>(path: string, body?: unknown, timeoutMs?: number) => this.json<T>('POST', path, { body: body ?? {}, timeoutMs });
  patch = <T = any>(path: string, body?: unknown) => this.json<T>('PATCH', path, { body: body ?? {} });
  put = <T = any>(path: string, body?: unknown) => this.json<T>('PUT', path, { body: body ?? {} });
  del = <T = any>(path: string, query?: Query) => this.json<T>('DELETE', path, { query });
}
