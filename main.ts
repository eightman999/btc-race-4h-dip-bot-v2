// Dip-buy strategy on the bars-replay harness.
//
// Entry: on each scored batch, buy a symbol whose latest close is at least DIP_FRACTION below
// the close LOOKBACK bars earlier, sizing the stake to the weight cap and the available cash.
// Exit: sell the whole position once it has been held MAX_HELD_BATCHES, or when the close
// reaches TAKE_PROFIT above or STOP_LOSS below the entry; EXIT_COOLDOWN_BATCHES batches must
// then pass before the same symbol may be bought again.
//
// The exit anchors on the fill price recorded in batch.fills, not on state.positions' cost.
// A fill's `price` is the price the buy actually executed at (the next bar's open moved by
// slippage and pool impact), which is the market level the take-profit and stop-loss bands are
// meant to measure. A position's `cost` is a fee-inclusive quote total, not a per-unit price:
// recovering a price from it would mean dividing by qty across the symbol's price/qty scales,
// and the bundled fee would sit inside the anchor and shift both bands.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 30; // bars back for the dip comparison
const DIP_FRACTION = 0.003; // buy when the close is >= 0.30% below the close 30 bars earlier
const TAKE_PROFIT = 1.01; // sell when the close is >= 1.00% above the entry fill price
const STOP_LOSS = 0.997; // sell when the close is <= 0.30% below the entry fill price
const MAX_HELD_BATCHES = 240;
const EXIT_COOLDOWN_BATCHES = 30;
const STAKE_QUOTE_UNITS = 350_000_000n;
const MAX_SLIPPAGE_BPS = 100;

const closesBySymbol = new Map<string, number[]>();
const entryFillPrices = new Map<string, number>();
const positionFirstSeenSeq = new Map<string, number>();
const lastExitBatchSeq = new Map<string, number>();
const minNotionalQuoteUnits = { value: 0n };

/**
 * Whether to sell the position on this batch: it has been held MAX_HELD_BATCHES, or the close
 * hit the take-profit / stop-loss band around the entry fill price. Stamps
 * positionFirstSeenSeq with the first batch the position is seen on.
 */
function shouldExitPosition(symbol: string, lastClose: number | undefined, batchSeq: number): boolean {
  let heldSinceSeq = positionFirstSeenSeq.get(symbol);
  if (heldSinceSeq === undefined) {
    heldSinceSeq = batchSeq;
    positionFirstSeenSeq.set(symbol, heldSinceSeq);
  }
  const entryFillPrice = entryFillPrices.get(symbol);
  const heldTooLong = batchSeq - heldSinceSeq >= MAX_HELD_BATCHES;
  const takeProfitHit = entryFillPrice !== undefined && lastClose !== undefined && lastClose >= entryFillPrice * TAKE_PROFIT;
  const stopLossHit = entryFillPrice !== undefined && lastClose !== undefined && lastClose <= entryFillPrice * STOP_LOSS;
  return heldTooLong || takeProfitHit || stopLossHit;
}

await runBars({
  onHello(state: BarsState): void {
    minNotionalQuoteUnits.value = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      let closes = closesBySymbol.get(bar.symbol);
      if (closes === undefined) closesBySymbol.set(bar.symbol, (closes = []));
      closes.push(Number(bar.c));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') entryFillPrices.set(fill.symbol, Number(fill.price));
      else {
        entryFillPrices.delete(fill.symbol);
        lastExitBatchSeq.set(fill.symbol, batch.seq);
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol);
      const lastClose = closes === undefined ? undefined : closes[closes.length - 1];
      const position = state.positions.get(symbol);

      if (position !== undefined && position.qty > 0n) {
        if (shouldExitPosition(symbol, lastClose, batch.seq)) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }

      positionFirstSeenSeq.delete(symbol);
      const exitedAtSeq = lastExitBatchSeq.get(symbol);
      if (exitedAtSeq !== undefined && batch.seq - exitedAtSeq < EXIT_COOLDOWN_BATCHES) continue;
      if (closes === undefined || closes.length <= LOOKBACK || lastClose === undefined) continue;
      const lookbackClose = closes[closes.length - 1 - LOOKBACK]!;
      if (lastClose > lookbackClose * (1 - DIP_FRACTION)) continue;

      let stake = STAKE_QUOTE_UNITS;
      const room = state.weightRoom(symbol);
      if (room < stake) stake = room;
      if (state.cash < stake) stake = state.cash;
      if (stake <= 0n || stake < minNotionalQuoteUnits.value) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    return orders;
  },
});
