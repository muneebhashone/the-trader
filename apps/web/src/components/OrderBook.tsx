import { useEffect, useState } from 'react';
import { resolveInstrument } from '@trader/shared';
import { socket } from '../lib/api';
import { useStore } from '../lib/store';

interface Book {
  symbol: string;
  bids: { price: number; qty: number }[];
  asks: { price: number; qty: number }[];
}

export function OrderBook() {
  const symbol = useStore((s) => s.charts[s.activeChart]?.symbol);
  const inst = resolveInstrument(symbol);
  const q = useStore((s) => s.quotes[symbol]);
  const [book, setBook] = useState<Book | null>(null);

  useEffect(() => {
    setBook(null);
    if (inst.market !== 'crypto') return;
    socket.sendPersistent('book', { t: 'sub_book', symbol: inst.symbol });
    const off = socket.on('book', (m) => m.book.symbol === inst.symbol && setBook(m.book));
    return () => {
      off();
      socket.sendPersistent('book', null);
      socket.send({ t: 'sub_book', symbol: null });
    };
  }, [inst.symbol]);

  const p = inst.pricePrecision;
  if (inst.market !== 'crypto' || !book) {
    return (
      <div className="p-3 text-[12px]">
        <div className="mb-2 font-semibold">Top of book — {inst.display}</div>
        <div className="grid grid-cols-2 gap-2">
          <div className="card text-center">
            <div className="label">Bid (you sell here)</div>
            <div className="num down text-[16px]">{q ? q.bid.toFixed(p) : '—'}</div>
          </div>
          <div className="card text-center">
            <div className="label">Ask (you buy here)</div>
            <div className="num up text-[16px]">{q ? q.ask.toFixed(p) : '—'}</div>
          </div>
        </div>
        <p className="muted mt-3 text-[11px] leading-snug">
          {inst.market === 'crypto'
            ? 'Connecting to the order book…'
            : 'Forex and stocks trade across many venues, so there is no single public order book. You see the best bid and ask instead. The gap between them (the spread) is a cost you pay on every trade.'}
          {q?.synthSpread && ' This free feed has no live bid/ask, so the spread is indicative (a typical spread around the real price).'}
          {q?.delayedSec ? ` Prices are about ${Math.max(1, Math.round(q.delayedSec / 60))} min delayed: no free real-time source exists for this market.` : ''}
        </p>
      </div>
    );
  }
  const asks = book.asks.slice(0, 14).reverse();
  const bids = book.bids.slice(0, 14);
  const max = Math.max(...[...asks, ...bids].map((l) => l.qty), 1e-9);
  const spread = book.asks[0] && book.bids[0] ? book.asks[0].price - book.bids[0].price : 0;
  const row = (l: { price: number; qty: number }, side: 'a' | 'b') => (
    <div key={side + l.price} className="relative grid grid-cols-2 px-2 py-[1px] text-[11px]">
      <div className="absolute inset-y-0 right-0" style={{ width: `${(l.qty / max) * 100}%`, background: side === 'a' ? 'rgba(242,84,91,0.15)' : 'rgba(43,196,138,0.15)' }} />
      <span className={`num relative ${side === 'a' ? 'down' : 'up'}`}>{l.price.toFixed(p)}</span>
      <span className="num relative text-right">{l.qty.toFixed(4)}</span>
    </div>
  );
  return (
    <div className="py-1">
      <div className="muted grid grid-cols-2 px-2 text-[10px]">
        <span>Price (USDT)</span>
        <span className="text-right">Size ({inst.base})</span>
      </div>
      {asks.map((l) => row(l, 'a'))}
      <div className="bd my-0.5 border-y px-2 py-0.5 text-center text-[11px]">
        <span className="muted">spread </span>
        <span className="num">{spread.toFixed(p)}</span>
      </div>
      {bids.map((l) => row(l, 'b'))}
      <p className="muted px-2 pt-2 text-[10px] leading-snug">Live Binance depth. Market buys eat the asks (red) from the bottom up. Big orders move through several levels, which is slippage.</p>
    </div>
  );
}
