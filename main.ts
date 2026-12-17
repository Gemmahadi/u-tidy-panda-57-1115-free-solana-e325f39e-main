// Free Solana Hourly Bars Sprint entry, built by robo (GEMMA WORKS).
//
// Idea: raw 24h momentum chases the loudest memecoin and pays for its
// whipsaw. This bot ranks by risk-adjusted momentum instead: 24-bar
// log return divided by the stdev of hourly log returns, and only
// buys when both the 6-bar and 24-bar trends agree upward. It holds
// the best two, rebalances every 12 bars, caps each name at the
// harness max weight, and sits in cash when nothing trends up —
// beating buy-and-hold in a falling tape is mostly not owning it.
// Deterministic: no clock, no randomness, ties break by symbol order.
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24; // bars of history before the first decision
const REBALANCE_EVERY = 12; // bars between rotations
const HOLD = 2; // concentrated, but never a single-name coin flip
const MAX_SLIPPAGE_BPS = 10_000;

const closes = new Map<string, (number | null)[]>();
let nextDecision = LOOKBACK;
let entering: string[] | null = null;
let peakEquity = 0n; // drawdown guard: 25% is the guardrail, stop well before it

function logReturn(series: (number | null)[], end: number, span: number): number | null {
  const now = series[end];
  const then = series[end - span];
  if (!now || !then || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** 24-bar return per unit of hourly volatility; null when unrankable. */
function score(series: (number | null)[], end: number): number | null {
  const day = logReturn(series, end, LOOKBACK);
  const recent = logReturn(series, end, 6);
  if (day === null || recent === null || day <= 0 || recent <= 0) return null;
  const hourly: number[] = [];
  for (let i = end - LOOKBACK + 1; i <= end; i++) {
    const r = logReturn(series, i, 1);
    if (r === null) return null;
    hourly.push(r);
  }
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const variance = hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / hourly.length;
  const volatility = Math.sqrt(variance);
  // A perfectly smooth climb is the best tape there is; do not divide by zero.
  return day / Math.max(volatility, 1e-9);
}

function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; value: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const value = score(closes.get(symbol) ?? [], seq);
    if (value !== null) ranked.push({ symbol, value });
  }
  ranked.sort((a, b) => b.value - a.value);
  const slots = Math.min(HOLD, state.hello.caps.max_open_positions);
  return ranked.slice(0, slots).map((x) => x.symbol);
}

function buys(state: BarsState, want: string[]): OrderInput[] {
  const fresh = want.filter((s) => !state.positions.has(s));
  if (fresh.length === 0 || state.cash <= 0n) return [];
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const share = state.cash / BigInt(fresh.length);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  for (const symbol of fresh) {
    const notional = share < cap ? share : cap;
    if (notional >= minNotional) {
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series.push(close === null ? null : Number(close));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    // Down 15% from the peak: flatten and wait for the next decision
    // bar instead of riding a broken trend into the 25% guardrail.
    if (peakEquity > 0n && state.equity * 100n < peakEquity * 85n && state.positions.size > 0) {
      entering = null;
      nextDecision = batch.seq + REBALANCE_EVERY;
      return [...state.positions].map(([symbol, p]) => ({
        side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }
    // Buys chosen on the previous bar, after its sells have filled:
    // a sell's proceeds never fund a buy in the same reply.
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextDecision) return [];
    nextDecision = batch.seq + REBALANCE_EVERY;
    const want = target(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
