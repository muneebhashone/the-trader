import { resolveInstrument, uid } from '@trader/shared';
import * as repo from './repo.ts';

export interface PriceAlert { id: string; symbol: string; price: number; direction: 'up' | 'down'; previous?: number; firedAt?: number; }

export class PriceAlerts {
  constructor(private notify: (alert: PriceAlert, price: number) => void) {}
  list(): PriceAlert[] { return repo.kvGet<PriceAlert[]>('price-alerts', []); }
  set(symbol: string, price: number, direction: 'up' | 'down', previous?: number): PriceAlert {
    if (!symbol || !Number.isFinite(price) || price <= 0 || !['up', 'down'].includes(direction)) throw new Error('symbol, positive price and direction up/down required');
    const alert: PriceAlert = { id: uid('pa_'), symbol: resolveInstrument(symbol).symbol, price, direction, previous };
    repo.kvSet('price-alerts', [...this.list(), alert]);
    return alert;
  }
  delete(id: string): boolean {
    const rows = this.list();
    repo.kvSet('price-alerts', rows.filter(a => a.id !== id));
    return rows.some(a => a.id === id);
  }
  quote(symbol: string, price: number, time = Date.now() / 1000): void {
    if (!Number.isFinite(price) || price <= 0) return;
    const rows = this.list();
    const fired: PriceAlert[] = [];
    let changed = false;
    for (const a of rows) {
      if (a.symbol !== symbol || a.firedAt !== undefined) continue;
      if (a.previous !== undefined && (a.direction === 'up' ? a.previous < a.price && price >= a.price : a.previous > a.price && price <= a.price)) {
        a.firedAt = time;
        fired.push(a);
      }
      a.previous = price;
      changed = true;
    }
    if (changed) repo.kvSet('price-alerts', rows);
    for (const a of fired) this.notify(a, price);
  }
}
