# CLI

Everything the desk does is also a command. The CLI talks to the same database and, for live data, the same running
server.

```bash
npm run -s trader -- help        # every command with its flags
```

Commands that read live quotes, place paper orders or use the broker bridge need the server running. Backtests,
research and most analytics work from the database and the data feeds directly.

## The book and the market

```bash
npm run -s trader -- accounts                 # accounts with id, mode, balance and run
npm run -s trader -- trades --last 10
npm run -s trader -- quote BTCUSDT
npm run -s trader -- macro                    # DXY, US 2y/10y and 2s10s, VIX, index CFDs, gold, oil, USDJPY, BTC
npm run -s trader -- scan                     # the whole board: trend, momentum, distance from MAs, ATR%, moves
npm run -s trader -- events                   # event risk for your holdings over the next 14 days
npm run -s trader -- edge-live                # CFTC positioning, crypto ETF flows, Reg SHO, fails-to-deliver, PSX
npm run -s trader -- feeds                    # which feed serves each market right now
```

## Risk

```bash
npm run -s trader -- risk                     # 1-day VaR 95/99, ES, correlations, each position's share of the tail
npm run -s trader -- risk --stress            # plus the crisis replays
npm run -s trader -- risk --add BTCUSDT:3000  # test a trade before you place it (negative USD = short)
npm run -s trader -- risk --stress --hypothetical --equity 25000 --add BTCUSDT:5000,SPY:10000
```

## Options and futures

```bash
npm run -s trader -- options BTC
npm run -s trader -- smile SPY
npm run -s trader -- surface ETH
npm run -s trader -- curve CL
npm run -s trader -- payoff "long 1 BTC-25DEC26-60000-C, short 1 BTC-25DEC26-70000-C"
npm run -s trader -- option-book
```

## Research

```bash
npm run -s trader -- strategies
npm run -s trader -- backtest donchian-breakout BTCUSDT 1d --from 2018-01-01 --audit
npm run -s trader -- optimize donchian-breakout BTCUSDT 1d --from 2018-01-01 --only entry,exit
npm run -s trader -- walkforward donchian-breakout BTCUSDT 1d --from 2018-01-01 --only entry,exit
npm run -s trader -- cpcv donchian-breakout BTCUSDT 1d --from 2019-01-01
npm run -s trader -- trials BTCUSDT           # every configuration ever tried on that data
npm run -s trader -- lab-replay <run id>      # re-run a recorded run and report MATCH or what changed
npm run -s trader -- universes
npm run -s trader -- portfolio xs-momentum @crypto 1d --from 2021-01-01 --audit
```

See the [Strategy Lab guide](../guides/strategy-lab.md) for the flags.

## Execution and the broker bridge

```bash
npm run -s trader -- algo BTCUSDT buy 2 --style vwap --minutes 60
npm run -s trader -- tca                      # what your fills really cost
npm run -s trader -- route status             # Alpaca / OANDA paper connection, limits, streams, kill switch
npm run -s trader -- route reconcile
npm run -s trader -- route kill "reason"      # cancel every broker order and block new ones
npm run -s trader -- calibrate                # fitted slippage per market, with a CI
npm run -s trader -- run start sma-cross BTCUSDT 15m --set fast=10,slow=30
npm run -s trader -- run drift <id>
```

`route rearm`, `route limits` with looser values, and `calibrate --apply` are yours to run. The desk guard blocks them
from Claude. See [safety](../reference/safety.md).

## Review

```bash
npm run -s trader -- stats
npm run -s trader -- readiness                # nine checks on whether your record supports real money
npm run -s trader -- benchmark                # alpha, beta, tracking error and capture against a benchmark
npm run -s trader -- attribution --backtest donchian-breakout SPY 1d --from 2005-01-01
npm run -s trader -- tax --method hifo
npm run -s trader -- calls                    # the desk's calls scored against real candles, with Brier
```

## Charts without the app

```bash
npm run -s trader -- render BTCUSDT 4h --overlays bb,ema:50 --levels auto
npm run -s trader -- structure BTCUSDT 1d     # swing highs/lows, trend, ATR, key levels
npm run -s trader -- profile BTCUSDT 1h --from 2026-11-01
```
