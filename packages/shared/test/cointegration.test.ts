import { describe, expect, it } from 'vitest';
import { cointegration } from '../src/cointegration.ts';

describe('Engle–Granger', () => {
  it('rejects for a stationary spread and mostly does not for independent random walks', () => {
    let seed = 42;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
    let x = 0, y = 0, e = 0;
    const xs: number[] = [], ys: number[] = [], pair: number[] = [];
    for (let i = 0; i < 3000; i++) {
      x += random(); y += random(); e = 0.3 * e + random();
      xs.push(x); ys.push(y); pair.push(2 + 1.4 * x + e);
    }
    let pass = 0, falsePass = 0, total = 0;
    for (let i = 200; i <= xs.length; i += 100) {
      const a = xs.slice(i - 200, i);
      if (cointegration(pair.slice(i - 200, i), a)?.rejects) pass++;
      if (cointegration(ys.slice(i - 200, i), a)?.rejects) falsePass++;
      total++;
    }
    expect(pass / total).toBeGreaterThan(0.9);
    expect(falsePass / total).toBeLessThan(0.2);
  });
});
