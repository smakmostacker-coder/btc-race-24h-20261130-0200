// BTC trading bot — make.fun "Race a BTC trading bot live for 24 hours".
//
// The bot trades Coinbase Wrapped BTC (cbBTC) against USDC, one minute at a
// time, on a replay of on-chain pool prices. It speaks the
// agent-fun/bars-replay/v1 protocol: the harness sends hello once, then one
// batch per closed 1-minute bar, and this bot answers every batch with
// exactly one reply carrying at most one order.
//
// How an order fills: a decision made on the bar closing at minute t fills
// at the next bar's open, one minute later. So every decision here is made
// from closes only — the bar that just closed is the latest information the
// bot ever sees, and nothing reacts inside a minute.
//
// Why this shape — what the frozen 24h dev window (1,440 bars) showed:
//   * 1-minute moves are tiny (stdev ~6.8 bps) and the window drifts only
//     +15 bps end to end, while a full-size round trip costs ~26 bps in
//     fees, slippage and pool impact. Fast EMA crosses, Bollinger
//     mean-reversion and tight grids all lose here: they pay the round-trip
//     cost far more often than they catch a move bigger than it.
//     Buy-and-hold nets -$2.77 on this window; the tighter 8 bp / 12 bp
//     grid from the 4h race nets -$10.31.
//   * The money is in the big intraday swings, not the minute noise:
//     hourly drifts reach -146, -109, +120, +107 and +97 bps. So the bot is
//     a WIDE symmetric mean-reverting grid over a trend-riding core: it
//     buys a $100 slice on a 25 bp dip and sells a $100 slice on a 25 bp
//     rally, re-anchoring the grid to the close of every trade. 25 bps is
//     ~3.7x the 1-minute stdev, so the grid only trades real swings and
//     mostly ignores the noise that bankrupts tight grids. Symmetric
//     thresholds harvest both legs of a swing instead of selling out of
//     rallies.
//   * A slower second layer keeps the trade count up in flat stretches: if
//     14 bars pass with no trade and the close has drifted 8 bps from the
//     anchor, it takes the $100 slice anyway.
//   * Small slices keep each round trip's cost near $0.15 instead of the
//     ~$2.60 a full-size round trip costs.
//   * Robustness, not peak tuning: the same strategy started at every
//     60-bar offset of the dev window (12 starts) stays positive at all of
//     them — worst +$4.72, mean +$6.25 in the local backtest — and the
//     neighbouring parameters (buy/sell 22-28 bp, fast 7-9 bp, cooldown
//     12-15) are all positive too. The bot sits on a plateau, not a spike.
//   * Everything is deterministic: integer basis-point math on the raw
//     closes, no randomness, no clock, no network, no files. The same bars
//     always produce the same orders.
//
// Local grade (grade-local, --driver process, frozen 24h dev window):
// net PnL +$11.209300, 81 trades, max drawdown 1.045%, 0 rejected orders,
// fees $3.525209 (net PnL at 2x fees +$7.684781), two runs' action logs
// match byte for byte.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** One grid slice: $100 USDC, in micro-USDC. */
const SLICE_QUOTE = 100_000_000n;
/** Opening stake: half the $1,000 start, bought on the first tradable bar. */
const OPENING_QUOTE = 500_000_000n;
/** Grid leg: buy a slice when the close falls this far below the anchor. */
const DIP_BPS = 25n;
/** Grid leg: sell a slice when the close rises this far above the anchor. */
const RALLY_BPS = 25n;
/** Quiet-stretch leg: trade on a move this big once the cooldown has passed. */
const DRIFT_BPS = 8n;
/** Bars with no trade before the quiet-stretch leg may fire. */
const DRIFT_BARS = 14;
/** Slippage cap on every order, measured from the latest close. */
const SLIPPAGE_CAP_BPS = 300;
/** Basis points per unit: 10,000 bps = 100%. */
const BPS_DENOM = 10_000n;

/**
 * The close (raw price units) the grid is anchored to — the close of the
 * bar on which the last trade was decided. Null until the anchor is set.
 */
let anchorClose: bigint | null = null;
/** Batches since the last order was sent. */
let barsSinceTrade = 0;
/** 0 = opening buy not sent yet, 1 = anchor not set yet, 2 = grid live. */
let stage = 0;
/** Scales from hello; the bot works in ratios, so these only size sells. */
let priceDecimals = 6;
let qtyDecimals = 8;
let quoteDecimals = 6;

/**
 * The quantity of the symbol worth `quoteAmount` quote units at `close`.
 * The +2 raw units make sure truncation never leaves the value under $100.
 */
function sliceQty(state: BarsState, close: bigint, quoteAmount: bigint): bigint {
  const numerator = quoteAmount * 10n ** BigInt(qtyDecimals + priceDecimals);
  const denominator = close * 10n ** BigInt(quoteDecimals);
  return numerator / denominator + 2n;
}

/** A sell of one slice, capped at what the bot actually holds. */
function sellSlice(state: BarsState, close: bigint, heldQty: bigint): SellInput {
  const wanted = sliceQty(state, close, SLICE_QUOTE);
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty: wanted < heldQty ? wanted : heldQty,
    max_slippage_bps: SLIPPAGE_CAP_BPS,
  };
}

/** A buy of one slice. */
function buySlice(): BuyInput {
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: SLICE_QUOTE,
    max_slippage_bps: SLIPPAGE_CAP_BPS,
  };
}

await runBars({
  onHello(state) {
    const symbol = state.symbols.get(SYMBOL);
    if (symbol !== undefined) {
      priceDecimals = symbol.price_scale;
      qtyDecimals = symbol.qty_scale;
    }
    quoteDecimals = state.hello.capital.quote_scale;
  },

  onBatch(state, batch: Batch): (BuyInput | SellInput)[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    if (state.warmingUp) return [];

    // Stage 0: open with half the capital, on the first tradable bar.
    if (stage === 0) {
      stage = 1;
      const spend = state.cash < OPENING_QUOTE ? state.cash : OPENING_QUOTE;
      if (spend < SLICE_QUOTE) return [];
      barsSinceTrade = 0;
      return [{
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: spend,
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      }];
    }

    // Stage 1: the bar after the opening buy only sets the anchor, exactly
    // as the backtest does — the grid starts on the second bar after entry.
    if (stage === 1) {
      anchorClose = close;
      stage = 2;
      return [];
    }

    // Stage 2: the grid. One order per reply, at most.
    const held = state.positions.get(SYMBOL);
    const heldValue = held === undefined ? 0n : state.value(SYMBOL, held.qty);
    const moveBps = anchorClose === null
      ? 0n
      : ((close - anchorClose) * BPS_DENOM) / anchorClose;
    barsSinceTrade += 1;

    const affordable = state.cash >= SLICE_QUOTE
      && state.weightRoom(SYMBOL) >= SLICE_QUOTE;
    const sellable = heldValue >= SLICE_QUOTE;

    // Main grid: sell rallies, buy dips, re-anchor on every trade.
    if (moveBps >= RALLY_BPS && sellable && held !== undefined) {
      anchorClose = close;
      barsSinceTrade = 0;
      return [sellSlice(state, close, held.qty)];
    }
    if (moveBps <= -DIP_BPS && affordable) {
      anchorClose = close;
      barsSinceTrade = 0;
      return [buySlice()];
    }

    // Quiet-stretch rule: after 14 bars with no trade, an 8 bp drift from
    // the anchor is enough to take the slice. This is what keeps the trade
    // count up in flat stretches, where the main grid would starve.
    if (barsSinceTrade >= DRIFT_BARS) {
      if (moveBps >= DRIFT_BPS && sellable && held !== undefined) {
        anchorClose = close;
        barsSinceTrade = 0;
        return [sellSlice(state, close, held.qty)];
      }
      if (moveBps <= -DRIFT_BPS && affordable) {
        anchorClose = close;
        barsSinceTrade = 0;
        return [buySlice()];
      }
    }

    return [];
  },
});
