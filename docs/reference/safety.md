# Safety

The Trader is for paper trading and research. These are the layers that keep it that way, from the innermost out.

## Every order Claude places is a paper order

- Orders fill in the local broker simulator against live market prices. They do not reach a broker.
- Orders are two-step: `exec_preview` runs the broker's checks and returns a single-use token valid for 120 seconds;
  `exec_place` accepts only that token. A preview that fails cannot be placed.
- The account mode is labelled on every result: `paper (live market data)` or `replay`. It is never real money.

## Trading rules

New accounts start with the rules on: a stop on every trade, 1% max risk per trade (for options, the structure's max
loss at expiry), a 3% daily loss limit, a cool-off after three losses, and ESMA retail leverage caps. The broker
enforces them on new risk, the way a prop firm does. Raising them is done under Account → Settings, by you.

## The order guard

The plugin's `PreToolUse` hook (`.claude/hooks/desk-guard.mjs`), enforced by Claude Code itself:

1. **Every paper order asks you first**, showing the exact order the preview checked. Set `TRADER_DESK_AUTOCONFIRM=1`
   to let previewed paper orders through, for scripted sessions.
2. **Real money is denied.** Shell commands that would switch live routing on, call the broker order or re-arm
   endpoints, loosen the pre-route limits or apply a cost calibration are blocked. Those stay with you at your own
   terminal. Start Claude Code with `TRADER_ALLOW_ROUTE=1` to hand them over for that session.
3. **The kill switch is never blocked.** A kill switch that asks first is not a kill switch.

## The broker bridge

The bridge connects to Alpaca and OANDA **paper** accounts. Shadow mode mirrors paper fills to the broker's paper
account to audit the simulator.

- Real-money endpoints need `TRADER_ROUTE_LIVE=1` in the server's environment, set by you. Shadow mode never uses them.
- Pre-route limits: a symbol allow-list, max order, position and daily notional, a price collar and a maximum quote
  age.
- The kill switch (`route kill`) cancels every open order at every broker and blocks new ones until `route rearm`. It
  survives a restart. Re-arming is a human action.
- Every request and response goes to an append-only audit log.

## Local only

The server binds to `127.0.0.1`. Accounts, trades and runs stay in `data/` on your machine. Keys in `.env` are read by
the server only. Nothing here is investment advice: see [DISCLAIMER.md](../../DISCLAIMER.md).
