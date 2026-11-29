import { randomBytes } from 'node:crypto';

/**
 * Two-step execution: exec_preview returns a short-lived, single-use token for exactly the order it checked, and
 * exec_place only accepts that token. Claude can't place an order it hasn't shown the trader, and can't change
 * the order between the preview and the fill.
 */
export interface Pending<T> {
  token: string;
  payload: T;
  summary: string;
  expiresAt: number;
}

export class ConfirmStore<T> {
  private pending = new Map<string, Pending<T>>();
  constructor(
    private ttlSec = 120,
    private now = () => Date.now() / 1000,
    /** called with the live pending set whenever it changes (the desk hooks read it to show what is being confirmed) */
    private onChange?: (pending: Pending<T>[]) => void,
  ) {}

  private changed() {
    this.onChange?.([...this.pending.values()]);
  }

  issue(payload: T, summary: string): Pending<T> {
    this.sweep();
    const p: Pending<T> = { token: randomBytes(4).toString('hex'), payload, summary, expiresAt: this.now() + this.ttlSec };
    this.pending.set(p.token, p);
    this.changed();
    return p;
  }

  /** Consume a token. Throws with the reason when it is unknown, used or expired. */
  take(token: string): Pending<T> {
    const p = this.pending.get(token);
    if (!p) throw new Error(`Unknown or already-used confirmation token "${token}". Run exec_preview again.`);
    this.pending.delete(token);
    this.changed();
    if (this.now() > p.expiresAt) throw new Error(`Confirmation token "${token}" expired (${this.ttlSec}s). Prices move; run exec_preview again.`);
    return p;
  }

  private sweep() {
    const t = this.now();
    for (const [k, p] of this.pending) if (t > p.expiresAt) this.pending.delete(k);
  }
}
