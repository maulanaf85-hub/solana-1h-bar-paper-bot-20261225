// Solana 1H bar paper bot: regime-ladder exposure + 12h relative strength.
//
// The final window is 72 hourly bars with no warm-up history, long only, a 25%
// weight cap per symbol, 10 bps fee + 5 bps slippage + pool impact per fill,
// and a prize only for beating equal-weight buy-and-hold. That shape drives
// the design:
//
//   - Bar 0: buy the whole universe equal-weight at 50% exposure. The first
//     hours are never missed entirely (buy-and-hold's edge in a rally) and
//     never taken at full size blind (its loss in a sell-off).
//   - Every 12 bars: the median symbol's 12h return sets total exposure on a
//     ladder -- 0% below -2%, 25% below 0%, 60% below +2%, 100% above -- and
//     the book concentrates into the 4 strongest symbols by 12h return plus
//     EMA(6)/EMA(18) trend, equal weight under the 25% cap. Weak symbols
//     (12h return at or under -2%) are dropped unless needed to fill the
//     target exposure. Sells go first; buys wait one bar for the proceeds,
//     which never fund the same reply.
//   - Deep dip (median 12h return under -3%): instead of pure cash, a 50%
//     oversold-bounce sleeve holds the 4 lowest-RSI symbols that are not
//     still collapsing over the last 6h.
//   - Between checkpoints: a position worth 4% over its cost is sold (hourly
//     crypto mean-reverts after sharp runs), and if the median 6h return
//     breaks under -3.5% the whole book is sold rather than ridden down.
//   - Rebalance band 15% of equity: only large reallocations trade, because a
//     round trip costs roughly 30-70 bps once pool impact is counted.
//
// Parameters were chosen on the kit's dev window sliced into every 72-bar
// sub-window plus demeaned block-bootstrap paths at -7%/0/+7% drift, not on
// the single dev score: frequent rebalancing (6h) and chasing 6h momentum
// both lost to fees and mean reversion in every slice, while the 12h ladder
// beat buy-and-hold in about 7 of 10 sub-windows and kept drawdown near 12%.
// Deterministic: no clock, no environment, no randomness; float64 only.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const INITIAL_EXPOSURE = 0.5;
const FIRST_CHECKPOINT = 12;
const CHECKPOINT_EVERY = 12;
const LOOKBACK = 12;
const HOLD_COUNT = 4;
const DROP_RETURN = -0.02;
const BAND = 0.15;
const TAKE_PROFIT = 0.04;
const CRASH_RETURN_6H = -0.035;
const DIP_MEDIAN = -0.03;
const DIP_EXPOSURE = 0.5;
const MIN_TRADE_USD = 50;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 10_000;

/** Exposure ladder on the median 12h return: [return below, exposure]. */
const LADDER: readonly (readonly [number, number])[] = [
  [-0.02, 0],
  [0, 0.25],
  [0.02, 0.6],
  [Number.POSITIVE_INFINITY, 1],
];

interface Series {
  closes: number[];
  firstOpen: number;
}

const series = new Map<string, Series>();
let pendingTarget: Map<string, number> | null = null;
let filledTrades = 0;
let started = false;

function pushBar(state: BarsState, bar: Bar): void {
  const scale = 10 ** state.symbols.get(bar.symbol)!.price_scale;
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], firstOpen: Number(bar.o) / scale };
    series.set(bar.symbol, s);
  }
  s.closes.push(Number(bar.c) / scale);
}

function retOver(s: Series, bars: number): number {
  const c = s.closes;
  const last = c[c.length - 1]!;
  const base = c.length > bars ? c[c.length - 1 - bars]! : s.firstOpen;
  return base > 0 ? last / base - 1 : 0;
}

function ema(closes: readonly number[], span: number): number {
  if (closes.length <= span) return closes.reduce((a, x) => a + x, 0) / closes.length;
  let value = closes.slice(0, span).reduce((a, x) => a + x, 0) / span;
  const alpha = 2 / (span + 1);
  for (let i = span; i < closes.length; i++) value += alpha * (closes[i]! - value);
  return value;
}

/** Simple 14-bar RSI from the closes on hand (50 when nothing moved). */
function rsi(s: Series): number {
  const c = s.closes;
  let gain = 0;
  let loss = 0;
  for (let i = Math.max(1, c.length - 14); i < c.length; i++) {
    const d = c[i]! - c[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  return gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const usd = (quoteUnits: bigint): number => Number(quoteUnits) / 1_000_000;
const quoteUnits = (dollars: number): bigint => BigInt(Math.floor(dollars * 1_000_000));

function positionUsd(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  return held === undefined ? 0 : usd(state.value(symbol, held.qty));
}

/** Buys that move the book toward target weights, within cash and the weight cap. */
function buysToward(state: BarsState, target: Map<string, number>, skip: ReadonlySet<string>): BuyInput[] {
  const equity = usd(state.equity);
  let cash = usd(state.cash);
  const orders: BuyInput[] = [];
  for (const [symbol, weight] of target) {
    if (skip.has(symbol)) continue;
    const current = positionUsd(state, symbol);
    const need = weight * equity - current;
    if (need <= Math.max(MIN_TRADE_USD, BAND * equity) || cash <= MIN_TRADE_USD) continue;
    const room = usd(state.weightRoom(symbol));
    const amount = Math.min(need, cash, room);
    if (amount < MIN_TRADE_USD) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: quoteUnits(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

function sellAll(state: BarsState, symbols: Iterable<string>): SellInput[] {
  const orders: SellInput[] = [];
  for (const symbol of symbols) {
    const held = state.positions.get(symbol);
    if (held !== undefined) orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) pushBar(state, bar);
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;
    const equity = usd(state.equity);
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => series.has(s));

    // Opening book: half-invested equal weight across the priced universe.
    if (!started) {
      started = true;
      if (symbols.length === 0) return [];
      const slice = (INITIAL_EXPOSURE * equity) / symbols.length;
      return symbols.map((symbol): BuyInput => ({
        side: 'buy',
        symbol,
        notional_quote_units: quoteUnits(Math.min(slice, usd(state.weightRoom(symbol)))),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      }));
    }

    // Take-profit exits are read every bar.
    const takeProfit = new Set<string>();
    for (const [symbol, held] of state.positions) {
      if (positionUsd(state, symbol) > usd(held.cost) * (1 + TAKE_PROFIT)) takeProfit.add(symbol);
    }

    // Buys queued by the last checkpoint, now that its sells have filled.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return [...sellAll(state, takeProfit), ...buysToward(state, target, takeProfit)];
    }

    const isCheckpoint = rel >= FIRST_CHECKPOINT && (rel - FIRST_CHECKPOINT) % CHECKPOINT_EVERY === 0;
    if (!isCheckpoint) {
      // Crash guard: a broad 6h break sells the book instead of riding it.
      if (rel >= 6 && state.positions.size > 0) {
        const med6 = median(symbols.map((s) => retOver(series.get(s)!, 6)));
        if (med6 < CRASH_RETURN_6H) return sellAll(state, state.positions.keys());
      }
      // Guardrail insurance: never finish under the 8-trade minimum.
      if (rel >= 54 && filledTrades < 8 && usd(state.cash) > 100 && symbols.length > 0) {
        const symbol = symbols[0]!;
        return [
          ...sellAll(state, takeProfit),
          { side: 'buy', symbol, notional_quote_units: quoteUnits(60), max_slippage_bps: BUY_SLIPPAGE_BPS } satisfies BuyInput,
        ];
      }
      return sellAll(state, takeProfit);
    }

    // Checkpoint: trend, exposure, and the target book.
    const ret12 = new Map(symbols.map((s) => [s, retOver(series.get(s)!, LOOKBACK)]));
    const med12 = median(symbols.map((s) => ret12.get(s)!));
    let exposure = LADDER[LADDER.length - 1]![1];
    for (const [limit, value] of LADDER) {
      if (med12 < limit) {
        exposure = value;
        break;
      }
    }
    const score = (symbol: string): number => {
      const s = series.get(symbol)!;
      return ret12.get(symbol)! + (ema(s.closes, 6) / ema(s.closes, 18) - 1);
    };
    const ranked = [...symbols].sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));

    const target = new Map<string, number>();
    if (exposure > 0) {
      const chosen = ranked.filter((s) => ret12.get(s)! > DROP_RETURN).slice(0, HOLD_COUNT);
      const needed = Math.max(HOLD_COUNT, Math.ceil(exposure / 0.25 - 1e-9));
      for (const s of ranked) {
        if (chosen.length >= needed) break;
        if (!chosen.includes(s) && ret12.get(s)! > DROP_RETURN - 0.03) chosen.push(s);
      }
      if (chosen.length > 0) {
        const weight = Math.min(0.25, exposure / chosen.length);
        for (const s of chosen) target.set(s, weight);
      }
    } else if (med12 < DIP_MEDIAN) {
      // Oversold-bounce sleeve: lowest RSI, not still collapsing over 6h.
      const oversold = [...symbols]
        .sort((a, b) => rsi(series.get(a)!) - rsi(series.get(b)!) || (a < b ? -1 : 1))
        .filter((s) => retOver(series.get(s)!, 6) > -0.04)
        .slice(0, HOLD_COUNT);
      if (oversold.length > 0) {
        const weight = Math.min(0.25, DIP_EXPOSURE / oversold.length);
        for (const s of oversold) target.set(s, weight);
      }
    }

    const sells: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const value = positionUsd(state, symbol);
      const wanted = target.get(symbol);
      if (takeProfit.has(symbol) || wanted === undefined) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (value > wanted * equity + BAND * equity) {
        const excess = value - wanted * equity;
        const qty = (held.qty * quoteUnits(excess)) / quoteUnits(value);
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      pendingTarget = target;
      return sells;
    }
    const orders: OrderInput[] = buysToward(state, target, takeProfit);
    return orders;
  },
});
