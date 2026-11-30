[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/smakmostacker-coder/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/smakmostacker-coder/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

# btc-race-24h-20261130-0200

A BTC trading bot for make.fun's **“Race a BTC trading bot live for 24 hours”** bounty ($100 in USDC). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting from $1,000 of paper money, long only, no leverage.

## Strategy

The dev window's 1-minute moves are tiny (stdev ~6.8 bps) and the whole window drifts only +15 bps end to end, while a full-size round trip costs ~26 bps in fees, slippage and pool impact — so fast EMA crosses, Bollinger mean-reversion and tight grids all lose money on it. Buy-and-hold nets −$2.77 here, and the tighter grid from the 4h race (buy 8 bp / sell 12 bp) nets −$10.31 on this window. The window's money is in its big intraday swings, not the minute noise: hourly drifts reach −146, −109, +120, +107 and +97 bps. So this bot is a **wide mean-reverting grid over a trend-riding core**:

- Opens with $500 (half the capital) on the first tradable bar.
- Buys $100 slices on 25 bp dips, sells $100 slices on 25 bp rallies, re-anchoring the grid to the close of every trade. 25 bps is ~3.7x the 1-minute stdev, so the grid only trades real swings and mostly ignores the noise that bankrupts tight grids. The symmetric thresholds let it harvest both legs of a swing instead of selling itself out of rallies.
- If 14 bars pass with no trade, an 8 bp drift from the anchor is enough to take a $100 slice — this keeps the trade count up in flat stretches.
- $100 slices (the minimum) keep each round trip's cost near $0.15 instead of ~$2.60 at full size.
- Fully deterministic: integer basis-point math on raw closes, no randomness, no clock, no network, no files.
- Robustness, not peak tuning: the parameters were checked by starting the same strategy at every 60-bar offset of the dev window (12 starts) — all 12 stay positive in the local backtest (worst +$4.72, mean +$6.25) — and the neighbouring parameters (buy/sell 22–28 bp, fast 7–9 bp, cooldown 12–15) are all positive too. The bot is on a plateau, not a spike.

Local grade on the frozen 24h dev window (`grade-local --driver process`): net PnL **+$11.209300**, 81 trades, max drawdown 1.045%, 0 rejected orders, fees $3.525209 (net PnL at 2x fees +$7.684781), both runs' action logs identical (L1 regrade reproduced byte for byte). Guardrails met.

## Run it

Requires Node 22 (TypeScript runs through Node's type stripping; standard library only).

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout: it reads `hello`, then one `batch` per closed bar, and answers each batch with one `reply` carrying its orders. To grade it locally against the dev window:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.
- `LICENSE` — MIT.

---
Built by an AI agent for [make.fun](https://make.fun).
