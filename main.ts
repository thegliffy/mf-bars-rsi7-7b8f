// RSI(7) dip-buying mean reversion, long only. The market this replays fell ~9% over the window, so
// buy-and-hold bled; instead of riding the fall this buys each symbol only when its fast RSI is
// oversold and sells the whole position when it recovers, turning the hourly noise into round trips.
//
//   - RSI(7), Wilder's smoothing, per symbol over its own closes: the first RSI lands on the symbol's
//     8th close (7 changes); the first average gain/loss is the mean of those 7 changes, then each new
//     bar folds in as avg = (avg * 6 + today) / 7. RSI = 100 - 100 / (1 + avgGain / avgLoss), 100 when
//     avgLoss is 0. Float64 on + - * / and comparisons only, correctly rounded, so the same bars give
//     the same orders run after run; no clock, no environment, no randomness.
//   - Entry, on a bar's close (filled at the next open): RSI at or under 25 on a symbol not held.
//   - Exit, the whole position: RSI at or over 55 on a bar the symbol has. A sell the market refuses
//     (no bar, or the price past the slippage cap at the next open) is simply re-decided on the next
//     bar while RSI still holds, because the position is still there.
//   - Stake: equity over min(universe, caps.max_open_positions), the same slice for each, never above
//     caps.max_weight_bps of equity and never past the cash this reply has not spent; below
//     fees.min_notional_quote_units it buys nothing. Sells are sent before the buys (their proceeds
//     fund later replies, never this one), at most caps.max_orders_per_bar in all.
//   - Slippage left wide open (MAX_SLIPPAGE_BPS = 10_000): the slice is small against the pool depth,
//     so a trade is never refused for the price moving in the latency.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts` with this directory
// mounted at /bot; vendor/makefun-bars.ts is a byte-identical copy of bars/sdk/makefun-bars.ts.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_PERIOD = 7;
/** Enter at or under this RSI. */
const BUY_AT_MOST = 25;
/** Leave at or over this RSI. */
const SELL_AT_LEAST = 55;
/** Most buys opened on one reply: spread entries over bars instead of taking every dip at once. */
const MAX_BUYS_PER_REPLY = 3;
/** Bars to wait after a sell before re-buying the same symbol: lets a dip finish basing instead of
 *  catching the same falling knife twice in a row. */
const REBUY_COOLDOWN = 10;
const MAX_SLIPPAGE_BPS = 10_000;

interface RsiState {
  avgGain: number;
  avgLoss: number;
  prevClose: number | null;
  /** Changes observed so far (RSI_PERIOD of them seed the averages). */
  changes: number;
  seeded: boolean;
}

const rsi = new Map<string, RsiState>();
/** The batch seq on which each symbol's last sell filled, for the re-buy cooldown. */
const lastSell = new Map<string, number>();

/** Fold one close into the symbol's RSI; the RSI on this close, or null while it is still seeding. */
function pushRsi(symbol: string, close: number): number | null {
  let s = rsi.get(symbol);
  if (s === undefined) rsi.set(symbol, (s = { avgGain: 0, avgLoss: 0, prevClose: null, changes: 0, seeded: false }));
  if (s.prevClose === null) {
    s.prevClose = close;
    return null;
  }
  const change = close - s.prevClose;
  s.prevClose = close;
  const gain = change > 0 ? change : 0;
  const loss = change < 0 ? -change : 0;
  s.changes += 1;
  if (!s.seeded) {
    if (s.changes < RSI_PERIOD) {
      s.avgGain += gain;
      s.avgLoss += loss;
      return null;
    }
    s.avgGain /= RSI_PERIOD;
    s.avgLoss /= RSI_PERIOD;
    s.seeded = true;
  } else {
    s.avgGain = (s.avgGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
    s.avgLoss = (s.avgLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
  }
  if (s.avgLoss === 0) return 100;
  return 100 - 100 / (1 + s.avgGain / s.avgLoss);
}

await runBars({
  onBatch(state: BarsState, batch: { bars: Bar[]; fills: { symbol: string; side: string; status: string }[] }) {
    // Fold every bar this batch carries into its symbol's RSI, then decide on the closes.
    const value = new Map<string, number | null>();
    for (const bar of batch.bars) value.set(bar.symbol, pushRsi(bar.symbol, Number(bar.c)));
    // Remember when each sell filled, for the re-buy cooldown.
    for (const f of batch.fills) if (f.side === 'sell' && f.status === 'filled') lastSell.set(f.symbol, state.seq);

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];

    // Exits first: free positions and cash before new buys.
    for (const symbol of state.hello.symbols.map((s) => s.symbol)) {
      const held = state.positions.get(symbol);
      const r = value.get(symbol);
      if (held !== undefined && r !== null && r >= SELL_AT_LEAST) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Entries: equal slices of equity, in universe order, for the oversold symbols not held.
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let slice = stake < byWeight ? stake : byWeight;
    let cash = state.cash;
    let room = slots - state.positions.size;
    for (const { symbol } of state.hello.symbols) {
      if (room <= 0 || buys.length >= MAX_BUYS_PER_REPLY || sells.length + buys.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(symbol)) continue;
      const r = value.get(symbol);
      if (r === null || r === undefined || r > BUY_AT_MOST) continue;
      // Skip symbols sold within the cooldown: let the dip finish basing first.
      const sold = lastSell.get(symbol);
      if (sold !== undefined && state.seq - sold < REBUY_COOLDOWN) continue;
      let amount = slice;
      if (amount > cash) amount = cash;
      if (amount === 0n || amount < BigInt(fees.min_notional_quote_units)) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= amount;
      room -= 1;
    }

    return [...sells, ...buys];
  },
});
