// Four-Hour Breakout + Burst Rider — a tokenized-stock trading bot for
// agent-fun/bars-replay/v1 (make.fun stocks-race-24h-20261202-0400).
//
// Idea (designed from the dev window's own price behaviour, no copied code):
// xStocks move in rare, fast, multi-hour trends (a pre-market NVDA spike, a
// mid-day broad rally) separated by long flat or choppy stretches. Chasing
// every wiggle pays ~40 bps a round trip and bleeds. So this bot only trades
// two well-separated kinds of move, and otherwise sits in cash:
//
//  Sleeve A "DayBreak" (all four assets): buy when the close breaks above
//  the highest high of the last 240 bars (4 hours). Ride it with a 100 bps
//  trailing stop (peak close to current close), a 720-bar max hold, and
//  pyramid adds on fresh highs while the move extends (+40 / +80 / +150 /
//  +300 bps from entry, +10% / +10% / +7.5% / +5% of equity). At +300 bps
//  sell half the sleeve (bank part of a big winner).
//
//  Sleeve B "Burst" (NVDAX and TSLAX only — the two volatile assets):
//  buy when the 30-minute log return beats 2.5x the rolling 60-minute
//  1-minute-return volatility (scaled to 30 minutes). 10% of equity, 150 bps
//  trailing stop, 240-bar max hold. Catches intraday bursts the 4-hour
//  breakout is too slow for, without touching the quiet ETFs.
//
// Risk: at most 25% of equity per sleeve-A entry (harness cap is 50% per
// position), cash- and weight-checked before every order, max 16 orders per
// reply, no new entries in the last 30 bars. Deterministic: every decision
// comes only from bars received on the wire; no clock, no randomness, no
// files, no network. Two runs on the same data send the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// ---- strategy constants (all in basis points unless noted) ----
const A_LOOKBACK = 240; // bars for the breakout high
const A_SIZE_BPS = 2500; // 25% of equity on a breakout entry
const A_TRAIL_BPS = 100; // trailing stop below the sleeve's peak close
const A_MAX_HOLD = 720; // bars
const A_TP_BPS = 300; // take half the sleeve off at +300 bps from entry
const A_ADDS: ReadonlyArray<{ thresholdBps: number; sizeBps: number; highBars: number }> = [
  { thresholdBps: 40, sizeBps: 1000, highBars: 60 },
  { thresholdBps: 80, sizeBps: 1000, highBars: 60 },
  { thresholdBps: 150, sizeBps: 750, highBars: 30 },
  { thresholdBps: 300, sizeBps: 500, highBars: 30 },
];
const B_ASSETS: ReadonlySet<Symbol> = new Set(['NVDAX', 'TSLAX']);
const B_SIZE_BPS = 1000; // 10% of equity
const B_K = 2.5; // 30-min return must beat K * rolling vol (scaled to 30 min)
const B_TRAIL_BPS = 150;
const B_MAX_HOLD = 240;
const NO_ENTRY_LAST_BARS = 30;
const WINDOW_BARS = 1440; // the published window length
const MAX_SLIPPAGE_BPS = 300; // fills run ~15-25 bps off the close; 300 is headroom, not a target
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

// ---- per-symbol market history (closes/highs as USDC floats, for signals) ----
interface History {
  closes: number[];
  highs: number[];
}
const history = new Map<Symbol, History>();

// ---- per-sleeve position state (qty tracked from fills only) ----
interface Sleeve {
  qty: bigint; // raw token units held by this sleeve
  entry: number; // fill price (USDC) of the first buy, 0 when flat
  peak: number; // highest close seen while holding
  bars: number; // bars held
  halfTaken: boolean;
  addsDone: boolean[];
}
function freshSleeve(): Sleeve {
  return { qty: 0n, entry: 0, peak: 0, bars: 0, halfTaken: false, addsDone: A_ADDS.map(() => false) };
}
const sleeves = new Map<Symbol, { A: Sleeve; B: Sleeve }>();
for (const s of SYMBOLS) sleeves.set(s, { A: freshSleeve(), B: freshSleeve() });

// Client ids embed the sleeve and symbol so the next batch's fills can be
// attributed back to the sleeve that sent them. Counters are deterministic:
// the same order sequence always produces the same ids.
const counters = new Map<string, number>();
function clientId(sleeve: 'A' | 'B', symbol: Symbol): string {
  const key = `${sleeve}:${symbol}`;
  const n = (counters.get(key) ?? 0) + 1;
  counters.set(key, n);
  return `${sleeve}-${symbol}-${n}`;
}

function logReturn(now: number, then: number): number {
  return Math.log(now / then);
}
function bps(x: number): number {
  return x * 10000;
}
function rollingVol(closes: number[], window: number): number | null {
  // Population std of the last `window` 1-minute log returns.
  if (closes.length < window + 1) return null;
  const rets: number[] = [];
  for (let j = closes.length - window; j < closes.length; j++) {
    rets.push(logReturn(closes[j], closes[j - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}
function maxHigh(highs: number[], lookback: number): number | null {
  // Highest high of the `lookback` bars before the latest one.
  if (highs.length < lookback + 1) return null;
  let m = -Infinity;
  for (let j = highs.length - 1 - lookback; j < highs.length - 1; j++) {
    if (highs[j] > m) m = highs[j];
  }
  return m;
}

function applyFill(fill: Fill): void {
  if (fill.status !== 'filled') return;
  const [sleeve, symbol] = fill.client_id.split('-') as ['A' | 'B', Symbol];
  if ((sleeve !== 'A' && sleeve !== 'B') || !sleeves.has(symbol)) return;
  const slv = sleeves.get(symbol)![sleeve];
  const qty = BigInt(fill.qty);
  if (fill.side === 'buy') {
    slv.qty += qty;
    if (slv.entry === 0) {
      const price = Number(BigInt(fill.price)) / 1e7;
      slv.entry = price;
      slv.peak = price;
    }
  } else {
    slv.qty -= qty;
    if (slv.qty <= 0n) {
      slv.qty = 0n;
      slv.entry = 0;
      slv.peak = 0;
      slv.bars = 0;
      slv.halfTaken = false;
      slv.addsDone = A_ADDS.map(() => false);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) applyFill(fill);

    // 2. Append the new bars to history (only what arrived; gaps stay gaps).
    for (const bar of batch.bars) {
      const symbol = bar.symbol as Symbol;
      if (!history.has(symbol)) history.set(symbol, { closes: [], highs: [] });
      const h = history.get(symbol)!;
      h.closes.push(Number(BigInt(bar.c)) / 1e7);
      h.highs.push(Number(BigInt(bar.h)) / 1e7);
    }

    if (state.warmingUp) return [];
    const lastBar = state.seq >= WINDOW_BARS - NO_ENTRY_LAST_BARS;

    // 3. Decide, with a running budget: buys in one reply may together spend
    // at most the cash held when deciding, and no position may pass 50% of
    // equity. Track what this reply already committed. Exits run in a first
    // pass over all symbols so a full reply never starves a stop-loss behind
    // another symbol's entries; adds and entries run in a second pass.
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const committed = new Map<Symbol, bigint>(); // notional committed per symbol this reply
    const equity = state.equity;
    const exited = new Set<string>(); // sleeves sold in this reply

    function buyRoom(symbol: Symbol): bigint {
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = state.value(symbol, held);
      const weightRoom = (5000n * equity) / 10000n - heldValue;
      const room = weightRoom - (committed.get(symbol) ?? 0n);
      return room > 0n ? room : 0n;
    }
    function buy(symbol: Symbol, sleeve: 'A' | 'B', sizeBps: number): void {
      if (orders.length >= 16) return;
      const want = (BigInt(sizeBps) * equity) / 10000n;
      let notional = want < cashLeft ? want : cashLeft;
      const room = buyRoom(symbol);
      if (notional > room) notional = room;
      if (notional < MIN_NOTIONAL) return;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId(sleeve, symbol),
      });
      cashLeft -= notional;
      committed.set(symbol, (committed.get(symbol) ?? 0n) + notional);
    }
    function sell(symbol: Symbol, sleeve: 'A' | 'B', qty: bigint): void {
      if (orders.length >= 16 || qty <= 0n) return;
      orders.push({
        side: 'sell',
        symbol,
        qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId(sleeve, symbol),
      });
      exited.add(`${sleeve}:${symbol}`);
    }

    // Pass 1 — exits (take-profit halves, trailing stops, max holds).
    for (const symbol of SYMBOLS) {
      const h = history.get(symbol);
      if (h === undefined || h.closes.length === 0) continue;
      const close = h.closes[h.closes.length - 1];
      const pair = sleeves.get(symbol)!;
      const a = pair.A;
      if (a.qty > 0n) {
        a.bars += 1;
        if (close > a.peak) a.peak = close;
        const gainBps = bps(logReturn(close, a.entry));
        const drawBps = bps(logReturn(close, a.peak));
        if (!a.halfTaken && gainBps >= A_TP_BPS) {
          sell(symbol, 'A', a.qty / 2n);
          a.halfTaken = true;
        } else if (drawBps <= -A_TRAIL_BPS || a.bars >= A_MAX_HOLD) {
          sell(symbol, 'A', a.qty);
        }
      }
      const b = pair.B;
      if (b.qty > 0n) {
        b.bars += 1;
        if (close > b.peak) b.peak = close;
        const drawBps = bps(logReturn(close, b.peak));
        if (drawBps <= -B_TRAIL_BPS || b.bars >= B_MAX_HOLD) {
          sell(symbol, 'B', b.qty);
        }
      }
    }

    // Pass 2 — pyramid adds and fresh entries (never in the last bars).
    for (const symbol of SYMBOLS) {
      const h = history.get(symbol);
      if (h === undefined || h.closes.length === 0) continue;
      const close = h.closes[h.closes.length - 1];
      const pair = sleeves.get(symbol)!;
      const a = pair.A;
      if (a.qty > 0n && !exited.has(`A:${symbol}`)) {
        const gainBps = bps(logReturn(close, a.entry));
        for (let k = 0; k < A_ADDS.length; k++) {
          const add = A_ADDS[k];
          if (a.addsDone[k] || gainBps < add.thresholdBps) continue;
          const hi = maxHigh(h.highs, add.highBars);
          if (hi !== null && close > hi) {
            buy(symbol, 'A', add.sizeBps);
            a.addsDone[k] = true;
          }
        }
      }
      if (lastBar) continue;
      if (a.qty === 0n) {
        const hi = maxHigh(h.highs, A_LOOKBACK);
        if (hi !== null && close > hi) {
          buy(symbol, 'A', A_SIZE_BPS);
          a.bars = 0;
          a.halfTaken = false;
          a.addsDone = A_ADDS.map(() => false);
        }
      }
      const b = pair.B;
      if (B_ASSETS.has(symbol) && b.qty === 0n) {
        const r30 = h.closes.length > 30 ? logReturn(close, h.closes[h.closes.length - 31]) : null;
        const vol = rollingVol(h.closes, 60);
        if (r30 !== null && vol !== null && r30 > B_K * vol * Math.sqrt(30)) {
          buy(symbol, 'B', B_SIZE_BPS);
          b.bars = 0;
          b.halfTaken = false;
        }
      }
    }
    return orders;
  },
});
