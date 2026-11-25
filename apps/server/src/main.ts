import path from 'node:path';
import dotenv from 'dotenv';
import { ROOT } from './paths.ts';

dotenv.config({ path: path.join(ROOT, '.env'), quiet: true } as any);
process.removeAllListeners('warning');
const { loadInfisicalSecrets } = await import('./secrets.ts');
loadInfisicalSecrets((m) => console.log(m));

const { createServer } = await import('./index.ts');
const port = Number(process.env.PORT ?? 4317);
const srv = await createServer({ port });
console.log(`[the-trader] server listening on http://127.0.0.1:${port}`);
console.log(`[the-trader] feeds: crypto=Binance(+Bybit/OKX fallback), metals=${process.env.OANDA_TOKEN ? 'OANDA' : 'OKX perp'}, forex=${process.env.OANDA_TOKEN ? 'OANDA' : 'Yahoo'}, stocks=${process.env.ALPACA_KEY_ID ? 'Alpaca' : 'Yahoo'}`);

const shutdown = async () => {
  await srv.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
