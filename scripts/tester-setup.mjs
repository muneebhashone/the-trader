#!/usr/bin/env node
// Sets up the pro-tester scenario on a running server (npm run dev): a $200k paper account ("Pro Day") holding a
// BTC seagull (long ~ATM call, short ~10% OTM put, short ~15% OTM call) on the first Deribit expiry 3 to 6 weeks
// out, then switches on rules that the seagull breaches (stops required, 1% max risk per trade). The trader inherits
// a bad book, as on a real desk. Paper only: nothing here can reach a broker.
//
//   node scripts/tester-setup.mjs            # creates "Pro Day" and makes it active
//   node scripts/tester-setup.mjs --clean    # same account, no options position (a clean book)
//   TRADER_URL=http://127.0.0.1:4317 node scripts/tester-setup.mjs

const BASE = (process.env.TRADER_URL ?? 'http://127.0.0.1:4317').replace(/\/$/, '');
const clean = process.argv.includes('--clean');

async function call(method, path, body) {
  const r = await fetch(`${BASE}/api/${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error(`${method} /api/${path}: HTTP ${r.status} ${data?.error ?? data?.message ?? text}`);
  return data;
}

const rules = (enabled) => ({ settings: { rules: { enabled, requireStop: true, maxRiskPct: 0.01, maxDailyLossPct: 0, maxTradesPerDay: 0, cooldownAfterLosses: 0, cooldownMinutes: 0 } } });

try {
  await call('GET', 'health');
} catch {
  console.error(`No server at ${BASE}. Start it first with: npm run dev`);
  process.exit(1);
}

const acct = await call('POST', 'accounts', { name: 'Pro Day', mode: 'live', balance: 200000 });
const id = acct.id ?? acct.account?.id;
console.log(`Created paper account "Pro Day" (${id}), $200,000.`);

try {
if (!clean) {
  await call('PATCH', `accounts/${id}`, rules(false));
  const now = Date.now() / 1000;
  const first = await call('GET', 'options/chain?root=BTC&compact=1');
  const expiry = first.expiries.find((e) => e - now >= 21 * 86400 && e - now <= 45 * 86400) ?? first.expiries.find((e) => e - now >= 21 * 86400);
  if (!expiry) throw new Error('no BTC expiry 3+ weeks out on Deribit');
  const ymd = new Date(expiry * 1000).toISOString().slice(0, 10);
  const c = await call('GET', `options/chain?root=BTC&compact=1&expiry=${ymd}`);
  const S = c.spot;
  const pick = (type, target) => c.quotes.filter((q) => q.contract.type === type && q.bid > 0 && q.ask > 0).sort((a, b) => Math.abs(a.contract.strike - target) - Math.abs(b.contract.strike - target))[0]?.contract.symbol;
  const legs = [
    { symbol: pick('call', S), side: 'buy', qty: 1 },
    { symbol: pick('put', S * 0.9), side: 'sell', qty: 1 },
    { symbol: pick('call', S * 1.15), side: 'sell', qty: 1 },
  ];
  if (legs.some((l) => !l.symbol)) throw new Error('could not find quoted strikes for the seagull');
  const r = await call('POST', 'options/combo', { accountId: id, legs });
  console.log(`Seagull on (${ymd}): ${legs.map((l) => `${l.side} ${l.qty} ${l.symbol}`).join(', ')}; net ${(r.preview.netPerPackageUsd >= 0 ? 'paid ' : 'received ') + Math.abs(r.preview.netPerPackageUsd).toFixed(0)} USD.`);
}

} finally {
  // rules go back on whatever happened above, so a failed setup never leaves an account with them off
  await call('PATCH', `accounts/${id}`, rules(true));
}
console.log('Rules ON: stops required, 1% max risk per trade.');
if (!clean) {
  // only hand the trader the account once its breach is confirmed by the server itself
  const a = (await call('GET', 'accounts')).accounts.find((x) => (x.accountId ?? x.account?.id ?? x.id) === id);
  const breaches = a?.options?.ruleBreaches ?? [];
  if (!breaches.length) throw new Error(`the seagull went on but the server reports no rule breach for ${id}: not activating it`);
  console.log(`Confirmed: ${breaches[0].underlying} options breach the rules (${breaches[0].rule.split(';')[0]}). That is the scenario.`);
}
await call('POST', `accounts/${id}/activate`);
console.log(`"Pro Day" (${id}) is now the active account.`);
console.log('\nNext: open Claude Code in an empty folder with the plugin installed and start with /premarket. See docs/TESTER-GUIDE.md.');
