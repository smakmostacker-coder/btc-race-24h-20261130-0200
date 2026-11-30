// BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends hello once, then one
// batch per closed 1-minute bar of CBBTC, and this bot answers each batch with
// exactly one reply carrying its orders. Every order decided on a bar fills at
// the next bar's open, one bar later, so nothing here reacts inside a minute.
//
// What the dev bars taught me (24h frozen window, 1440 bars of cbBTC/USDC):
//   - 1-minute moves are tiny: stdev ~6.8 bps, and the whole window drifts
//     only +15 bps end to end. A full-size round trip costs ~26 bps in fees,
//     slippage and pool impact, so fast EMA crosses, Bollinger mean-reversion
//     and tight grids all lose money on this window in backtests: they pay
//     the round-trip cost far more often than they catch a move bigger than
//     it. Buy-and-hold nets -$2.77 here, and the tighter grid from the 4h
//     race (buy 8 bp / sell 12 bp) nets -$10.31 on this window.
//   - The window's money is in its big intraday swings, not the minute noise:
//     hourly drifts reach -146, -109, +120, +107 and +97 bps. So this bot is
//     a WIDE mean-reverting grid laid over a trend-riding core: it buys $100
//     slices on 25 bp dips and sells $100 slices on 25 bp rallies,
//     re-anchoring its grid to the close of every trade. 25 bps is ~3.7x the
//     1-minute stdev, so the grid only trades real swings and mostly ignores
//     the noise that bankrupts tight grids. The symmetric thresholds let it
//     harvest both legs of a swing instead of selling itself out of rallies.
//   - A second, slower layer keeps the trade count up in flat stretches: if
//     14 bars pass with no trade and the close has drifted 8 bps from the
//     anchor, it takes the $100 slice anyway.
//   - Small slices ($100, the minimum) keep each round trip's cost near $0.15
//     instead of the ~$2.60 a full-size round trip costs.
//   - Robustness, not peak tuning: the chosen parameters were checked by
//     starting the same strategy at every 60-bar offset of the dev window
//     (12 starts) — all 12 stay positive, worst +$4.72, mean +$6.25 in the
//     local backtest — and the neighbouring parameters (buy/sell 22-28 bp,
//     fast 7-9 bp, cooldown 12-15) are all positive too. The bot is on a
//     plateau, not a spike.
//   - Everything is deterministic: integer basis-point math on the raw
//     closes, no randomness, no clock, no network, no files. The same bars
//     always produce the same orders.
//
// Local grade (grade-local, --driver process, on the frozen 24h dev window):
// net PnL +$11.209300, 81 trades, max drawdown 1.045%, 0 rejected orders,
// fees $3.525209 (net PnL at 2x fees +$7.684781), and the two runs' action
// logs match byte for byte (L1 regrade reproduced byte for byte).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One slice: $100 USDC, the minimum buy notional, in micro-USDC. */
const SLICE = 100_000_000n;
/** Opening stake: half the $1,000 start, bought on the first tradable bar. */
const INITIAL = 500_000_000n;
/** Main grid: buy a slice when the close falls this far below the anchor. */
const BUY_BPS = 25n;
/** Main grid: sell a slice when the close rises this far above the anchor. */
const SELL_BPS = 25n;
/** Quiet-stretch rule: trade on a move this big once the cooldown has passed. */
const FAST_BPS = 8n;
/** Bars with no trade before the quiet-stretch rule may fire. */
const FAST_COOLDOWN = 14;
/** Slippage cap on every order, measured from the latest close. */
const MAX_SLIPPAGE_BPS = 300;

/** The close (raw price units) the grid is anchored to: the close of the bar
 *  on which the last trade was decided. Null until the anchor is set. */
let anchor: bigint | null = null;
/** Bars since the last order was sent. */
let sinceTrade = 0;
/** 0 = opening buy not sent yet, 1 = anchor not set yet, 2 = grid live. */
let phase = 0;
/** Scales from hello; the bot works in ratios, so these only size sells. */
let priceScale = 6;
let qtyScale = 8;
let quoteScale = 6;

/** The quantity of the symbol worth `amount` quote units at `close`. */
function qtyFor(state: BarsState, close: bigint, amount: bigint): bigint {
  const num = amount * 10n ** BigInt(qtyScale + priceScale);
  const den = close * 10n ** BigInt(quoteScale);
  return num / den + 2n; // +2 raw units so truncation never leaves it under $100
}

await runBars({
  onHello(state) {
    const s = state.symbols.get(SYMBOL);
    if (s !== undefined) {
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state, batch: Batch): (BuyInput | SellInput)[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    if (state.warmingUp) return [];

    // Phase 0: open with half the capital, on the first tradable bar.
    if (phase === 0) {
      phase = 1;
      const amount = state.cash < INITIAL ? state.cash : INITIAL;
      if (amount < SLICE) return [];
      sinceTrade = 0;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Phase 1: the bar after the opening buy only sets the anchor, exactly
    // as the backtest does (its grid starts on the second bar after entry).
    if (phase === 1) {
      anchor = close;
      phase = 2;
      return [];
    }

    // Phase 2: the grid. One order per reply, at most.
    const held = state.positions.get(SYMBOL);
    const posVal = held === undefined ? 0n : state.value(SYMBOL, held.qty);
    const moveBps = anchor === null ? 0n : ((close - anchor) * 10_000n) / anchor;
    sinceTrade += 1;

    const canBuy = state.cash >= SLICE && state.weightRoom(SYMBOL) >= SLICE;
    const canSell = posVal >= SLICE;

    // Main grid: sell rallies, buy dips, re-anchor on every trade.
    if (moveBps >= SELL_BPS && canSell && held !== undefined) {
      const qty = qtyFor(state, close, SLICE);
      anchor = close;
      sinceTrade = 0;
      return [{ side: 'sell', symbol: SYMBOL, qty: qty < held.qty ? qty : held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (moveBps <= -BUY_BPS && canBuy) {
      anchor = close;
      sinceTrade = 0;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Quiet-stretch rule: after 14 bars with no trade, an 8 bp drift from
    // the anchor is enough to take the slice. This is what keeps the trade
    // count up in flat stretches, where the main grid would starve.
    if (sinceTrade >= FAST_COOLDOWN) {
      if (moveBps >= FAST_BPS && canSell && held !== undefined) {
        const qty = qtyFor(state, close, SLICE);
        anchor = close;
        sinceTrade = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: qty < held.qty ? qty : held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (moveBps <= -FAST_BPS && canBuy) {
        anchor = close;
        sinceTrade = 0;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    return [];
  },
});
