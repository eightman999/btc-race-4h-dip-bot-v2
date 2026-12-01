import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 30; // bars back for the dip comparison
const DIP_FRACTION = 0.003; // buy when the close is >= 0.30% below the close 30 bars earlier
const TAKE_PROFIT = 1.01; // sell when the close is >= 1.00% above the entry fill price
const STOP_LOSS = 0.997; // sell when the close is <= 0.30% below the entry fill price
const MAX_HELD_BATCHES = 240;
const EXIT_COOLDOWN_BATCHES = 30;
const STAKE_QUOTE_UNITS = 350_000_000n;
const MAX_SLIPPAGE_BPS = 100;

const closes = new Map<string, number[]>();
const entryPrices = new Map<string, number>();
const firstSeenSeq = new Map<string, number>();
const lastExitSeq = new Map<string, number>();
const minNotional = { value: 0n };

await runBars({
  onHello(state: BarsState): void {
    minNotional.value = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      let list = closes.get(bar.symbol);
      if (list === undefined) closes.set(bar.symbol, (list = []));
      list.push(Number(bar.c));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') entryPrices.set(fill.symbol, Number(fill.price));
      else {
        entryPrices.delete(fill.symbol);
        lastExitSeq.set(fill.symbol, batch.seq);
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const list = closes.get(symbol);
      const last = list === undefined ? undefined : list[list.length - 1];
      const position = state.positions.get(symbol);

      if (position !== undefined && position.qty > 0n) {
        let since = firstSeenSeq.get(symbol);
        if (since === undefined) {
          since = batch.seq;
          firstSeenSeq.set(symbol, since);
        }
        const entry = entryPrices.get(symbol);
        const heldOut = batch.seq - since >= MAX_HELD_BATCHES;
        const takeProfit = entry !== undefined && last !== undefined && last >= entry * TAKE_PROFIT;
        const stopLoss = entry !== undefined && last !== undefined && last <= entry * STOP_LOSS;
        if (heldOut || takeProfit || stopLoss) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }

      firstSeenSeq.delete(symbol);
      const exitedAt = lastExitSeq.get(symbol);
      if (exitedAt !== undefined && batch.seq - exitedAt < EXIT_COOLDOWN_BATCHES) continue;
      if (list === undefined || list.length <= LOOKBACK || last === undefined) continue;
      const previous = list[list.length - 1 - LOOKBACK]!;
      if (last > previous * (1 - DIP_FRACTION)) continue;

      let amount = STAKE_QUOTE_UNITS;
      const room = state.weightRoom(symbol);
      if (room < amount) amount = room;
      if (state.cash < amount) amount = state.cash;
      if (amount <= 0n || amount < minNotional.value) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    return orders;
  },
});
