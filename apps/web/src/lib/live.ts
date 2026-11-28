import { socket, get } from './api';
import { S, loadPrefs, pushWatch, toast } from './store';
import { chartRegistry } from '../chart/ChartPane';
import { activeChartCfg } from './store';
import { post } from './api';
import { refreshLessons } from './actions';

let started = false;

/** Wire the websocket stream into the store. */
export async function startLive() {
  if (started) return;
  started = true;
  await loadPrefs();
  try {
    const wl = await get<string[]>('/watchlist');
    S().set({ watchlist: wl });
  } catch {
    /* server down: socket will retry */
  }
  socket.onStatus = (c) => S().set({ connected: c });

  socket.on('init', (m) => {
    const quotes: Record<string, any> = {};
    for (const q of m.quotes) quotes[q.symbol] = q;
    const accounts: Record<string, any> = {};
    for (const a of m.accounts) accounts[a.accountId] = a;
    const s = S();
    S().set({
      quotes: { ...s.quotes, ...quotes },
      accounts,
      activeAccountId: m.active,
      replay: m.replay,
      replayChartId: m.replay ? s.replayChartId ?? activeChartCfg().id : null,
      coach: m.coach,
      feeds: m.feeds,
      ready: true,
    });
    pushWatch();
  });

  // batch quote updates to one store write per frame
  let pending: Record<string, any> = {};
  let scheduled = false;
  socket.on('quote', (m) => {
    pending[m.q.symbol] = m.q;
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      const q = pending;
      pending = {};
      S().set({ quotes: { ...S().quotes, ...q } });
    });
  });

  socket.on('account', (m) => {
    const { t: _t, ...view } = m;
    void _t;
    S().set({ accounts: { ...S().accounts, [view.accountId]: view } });
  });

  socket.on('replay_state', (m) => {
    S().set({ replay: m.state, ...(m.state ? {} : { replayChartId: null }) });
  });
  socket.on('replay_bars', (m) => S().set({ replay: m.state }));

  socket.on('coach', (m) => {
    const prev = S().coach;
    const { t: _t, ...coach } = m;
    void _t;
    const newMsgs = coach.messages.filter((x: any) => !x.read && !prev.messages.some((p) => p.id === x.id));
    const newAnn = coach.annotations.filter((x: any) => !prev.annotations.some((p) => p.id === x.id));
    const newMissions = coach.missions.filter((x: any) => !prev.missions.some((p) => p.id === x.id));
    S().set({ coach, missions: coach.missions });
    if (S().ready) {
      for (const x of newMsgs) toast(x.title ?? x.body.slice(0, 120), 'coach', 'Coach');
      if (newAnn.length) toast(`Coach marked ${newAnn.length} thing${newAnn.length > 1 ? 's' : ''} on your chart${newAnn[0] ? ` (${newAnn[0].symbol})` : ''}.`, 'coach', 'Coach');
      if (newMissions.length) toast(`New mission: ${newMissions[0].title}`, 'coach', 'Coach');
    }
  });
  socket.on('coach_feedback', () => {
    S().set({ tradesVersion: S().tradesVersion + 1 });
    toast('Coach reviewed a trade — see the Journal.', 'coach', 'Coach');
  });

  socket.on('event', (m) => {
    const e = m.e;
    if (!e) return;
    switch (e.type) {
      case 'fill': {
        const f = e.fill;
        const kind = f.kind === 'sl' ? 'Stop loss hit' : f.kind === 'tp' ? 'Take profit hit' : f.kind === 'liquidation' ? 'LIQUIDATED' : 'Filled';
        toast(`${f.side.toUpperCase()} ${+f.qty.toFixed(6)} ${f.symbol} @ ${f.price}${f.realizedPnl ? ` · P&L ${f.realizedPnl >= 0 ? '+' : ''}${f.realizedPnl.toFixed(2)}` : ''}`, f.kind === 'liquidation' ? 'error' : f.kind === 'sl' ? 'warn' : 'success', kind);
        break;
      }
      case 'trade_closed':
        S().set({ tradesVersion: S().tradesVersion + 1 });
        break;
      case 'margin_call':
        toast(`Margin level ${(e.marginLevel * 100).toFixed(0)}% — positions will be liquidated below the stop-out level.`, 'error', 'Margin call');
        break;
      case 'liquidation':
        toast(`${e.symbol} is being liquidated (margin level ${(e.marginLevel * 100).toFixed(0)}%).`, 'error', 'Stop-out');
        break;
      case 'notice':
        toast(e.message, e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : 'info');
        break;
      case 'algo':
        S().set({ algosVersion: (S().algosVersion ?? 0) + 1 });
        break;
    }
    S().set({ tradesVersion: e.type === 'fill' ? S().tradesVersion + 1 : S().tradesVersion });
  });

  // chart snapshots requested by the server (trade entry/exit, coach)
  socket.on('snapshot_req', async (m) => {
    const handles = [...chartRegistry.values()];
    const h = m.symbol ? handles.find((x) => x.symbol === m.symbol) : chartRegistry.get(activeChartCfg().id);
    if (!h) {
      post('/snapshots', { reqId: m.reqId, unavailable: true }).catch(() => {});
      return;
    }
    try {
      const png = await h.capture();
      await post('/snapshots', { reqId: m.reqId, tradeId: m.tradeId, kind: m.kind, symbol: h.symbol, png });
    } catch {
      post('/snapshots', { reqId: m.reqId, unavailable: true }).catch(() => {});
    }
  });

  socket.connect();
  refreshLessons().catch(() => {});

  // share what the user is looking at with the coach (bridge/state.json)
  setInterval(() => {
    const s = S();
    if (!s.connected) return;
    const lesson = s.activeLesson ? [...s.lessons, ...s.missions].find((l) => l.id === s.activeLesson) : null;
    socket.send({
      t: 'client_state',
      state: {
        activeAccountId: s.activeAccountId,
        effectiveAccount: s.replay ? 'replay' : 'live',
        activeChart: s.activeChart,
        layout: s.layout,
        tz: s.tz,
        charts: s.charts.slice(0, s.layout).map((c) => {
          const h = chartRegistry.get(c.id);
          const vr = h?.visibleRange() ?? null;
          return { id: c.id, symbol: h?.symbol ?? c.symbol, tf: h?.tf ?? c.tf, chartType: c.chartType, indicators: c.indicators, visibleRange: vr && { ...vr, fromISO: new Date(vr.from * 1000).toISOString(), toISO: new Date(vr.to * 1000).toISOString() }, replay: !!s.replay && s.replayChartId === c.id };
        }),
        lesson: lesson ? { id: lesson.id, title: lesson.title, task: lesson.task, status: s.progress.find((p) => p.lessonId === lesson.id)?.status ?? 'started' } : null,
      },
    });
  }, 2000);
}
