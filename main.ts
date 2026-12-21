// Solana 1H bar paper sprint bot (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: the final window is only 72 hourly bars with no
// warm-up, so this bot uses short lookbacks and starts trading after eight
// closes. Every six bars it ranks the whole universe by a blend of 6-bar and
// 18-bar momentum plus the EMA(6)/EMA(15) trend gap, divided by recent hourly
// volatility, with a small bonus for closing near the recent high. How much
// of the book is invested at all is decided separately by market breadth:
// when most symbols sit above their slow EMA the bot is almost fully
// invested in the top four names (inverse-volatility weights, capped under
// the harness weight cap); when breadth collapses it retreats toward cash
// and keeps only a small stake in the strongest one or two names, so a
// falling tape hurts far less than buy-and-hold while a rising tape is
// still ridden. Between rebalances, a position that loses 4% against its
// cost, or breaks well below its slow EMA with negative short momentum, is
// sold at once and blacklisted for twelve bars.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Paper money only; orders are decided on one bar and fill at the next open
// under the harness model, and sell proceeds never fund a same-reply buy
// (rotation is two-phase: sells one bar, buys the next).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const FAST_EMA = 6;
const SLOW_EMA = 15;
const SHORT_LOOKBACK = 6;
const LONG_LOOKBACK = 18;
const VOL_WINDOW = 18;
const MIN_HISTORY = 8; // closes needed before the first decision
const REBALANCE_EVERY = 6; // bars between portfolio rebalances
const MAX_PICKS = 4;
const WEIGHT_CAP = 0.24; // stay a hair under the 25% harness cap
const STOP_LOSS = -0.04; // unrealised return vs cost that forces an exit
const BLACKLIST_BARS = 12;
const MIN_TRADE_FRACTION = 0.025; // ignore dust adjustments under 2.5% of equity
const BUY_SLIPPAGE_BPS = 220;
const SELL_SLIPPAGE_BPS = 300; // exits should fill even in a fast tape

interface Reading {
  symbol: string;
  close: number;
  score: number;
  vol: number; // hourly log-return stdev, floored
  retShort: number;
  retLong: number;
  aboveSlow: boolean;
  eligible: boolean;
}

// Close history per symbol, oldest first, in plain USDC terms.
const history = new Map<string, number[]>();
// Symbol -> first seq at which it may be bought again after a forced exit.
const blacklistedUntil = new Map<string, number>();
// Target weights (fraction of equity) waiting for the buy phase of a rotation.
let pendingTargets: Map<string, number> | null = null;
let lastRebalanceSeq = -1000;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let acc = values[0] as number;
  for (let i = 1; i < values.length; i++) acc += k * ((values[i] as number) - acc);
  return acc;
}

function retOver(closes: number[], bars: number): number {
  const n = closes.length;
  const back = Math.min(bars, n - 1);
  if (back <= 0) return 0;
  return (closes[n - 1] as number) / (closes[n - 1 - back] as number) - 1;
}

function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  const start = Math.max(1, closes.length - VOL_WINDOW);
  for (let i = start; i < closes.length; i++) {
    rets.push(Math.log((closes[i] as number) / (closes[i - 1] as number)));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function readSymbol(symbol: string, closes: number[]): Reading {
  const close = closes[closes.length - 1] as number;
  const fast = ema(closes, FAST_EMA);
  const slow = ema(closes, SLOW_EMA);
  const retShort = retOver(closes, SHORT_LOOKBACK);
  const retLong = retOver(closes, LONG_LOOKBACK);
  const vol = hourlyVol(closes);
  const trendGap = fast / slow - 1;
  // Breakout flavour: how close the latest close is to the recent high.
  const window = closes.slice(-Math.min(closes.length, LONG_LOOKBACK + 1));
  const recentHigh = Math.max(...window);
  const nearHigh = close / recentHigh - 1; // in (-1, 0]
  const raw = 0.5 * retShort + 0.35 * retLong + 1.1 * trendGap + 0.25 * nearHigh;
  const score = raw / (vol * Math.sqrt(SHORT_LOOKBACK));
  const aboveSlow = close > slow;
  // Entry bar: above the slow EMA, not falling hard over the short window,
  // and a positive risk-adjusted score. (A stricter bar was tried against
  // the dev window and only delayed re-entry after dips, so it stays loose;
  // breadth, not the entry bar, is what controls total exposure.)
  const eligible = aboveSlow && retShort > -0.012 && score > 0;
  return { symbol, close, score, vol, retShort, retLong, aboveSlow, eligible };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

// Breadth decides exposure; ranking decides names. Returns target weights.
function planTargets(state: BarsState, readings: Reading[]): Map<string, number> {
  const targets = new Map<string, number>();
  if (readings.length === 0) return targets;
  const held = new Set(state.positions.keys());
  const ranked = [...readings].sort((a, b) => {
    // Incumbents get a small score bonus so the book does not churn on noise.
    const sa = a.score + (held.has(a.symbol) ? 0.18 : 0);
    const sb = b.score + (held.has(b.symbol) ? 0.18 : 0);
    return sb - sa;
  });
  const breadth = readings.filter((r) => r.aboveSlow).length / readings.length;
  const medianLong = median(readings.map((r) => r.retLong));
  const eligible = ranked.filter(
    (r) => r.eligible && state.seq >= (blacklistedUntil.get(r.symbol) ?? -1),
  );

  let exposure: number;
  let picks: Reading[];
  if (breadth >= 0.55 && medianLong > -0.01 && eligible.length >= 3) {
    exposure = 0.96; // healthy tape: ride it, cash is the drag
    picks = eligible.slice(0, MAX_PICKS);
  } else if (breadth >= 0.4 && eligible.length >= 2) {
    exposure = 0.72;
    picks = eligible.slice(0, MAX_PICKS);
  } else if (eligible.length >= 1) {
    exposure = 0.45; // mixed tape: part in, the rest sheltered
    picks = eligible.slice(0, 3);
  } else {
    // Nothing qualifies: keep a small stake in the least-weak names so a
    // sharp rebound is not missed entirely, the rest stays in cash.
    exposure = 0.22;
    picks = ranked
      .filter((r) => r.retShort > -0.035 && state.seq >= (blacklistedUntil.get(r.symbol) ?? -1))
      .slice(0, 2);
  }
  if (picks.length === 0) return targets;

  // Inverse-volatility weights, iteratively capped at WEIGHT_CAP with the
  // excess redistributed to the names still under the cap.
  const weights = new Map<string, number>();
  let remaining = exposure;
  let pool = [...picks];
  while (pool.length > 0 && remaining > 1e-9) {
    const invTotal = pool.reduce((a, r) => a + 1 / r.vol, 0);
    const capped = pool.filter((r) => (remaining * (1 / r.vol)) / invTotal > WEIGHT_CAP);
    if (capped.length === 0) {
      for (const r of pool) weights.set(r.symbol, (remaining * (1 / r.vol)) / invTotal);
      break;
    }
    for (const r of capped) {
      weights.set(r.symbol, WEIGHT_CAP);
      remaining -= WEIGHT_CAP;
    }
    pool = pool.filter((r) => !capped.includes(r));
  }
  for (const [symbol, w] of weights) if (w > 0.01) targets.set(symbol, w);
  return targets;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

await runBars({
  onBatch(state, batch) {
    // Fold this batch's bars into the close history first: the decision for
    // bar k may use bar k's close, fills happen at bar k+1's open.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const orders: OrderInput[] = [];

    const readings: Reading[] = [];
    for (const [symbol, closes] of history) {
      if (closes.length >= MIN_HISTORY) readings.push(readSymbol(symbol, closes));
    }
    const bySymbol = new Map(readings.map((r) => [r.symbol, r]));

    // 1) Forced exits, checked every bar: hard stop-loss vs cost, or a clear
    //    trend break (well under the slow EMA with short momentum negative).
    const forcedOut = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = positionValue(state, symbol);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const reading = bySymbol.get(symbol);
      const closes = history.get(symbol) ?? [];
      const slow = closes.length >= MIN_HISTORY ? ema(closes, SLOW_EMA) : null;
      const trendBreak =
        reading !== undefined &&
        slow !== null &&
        reading.close < slow * 0.975 &&
        reading.retShort < -0.015;
      if (pnl <= STOP_LOSS || trendBreak) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        forcedOut.add(symbol);
        blacklistedUntil.set(symbol, state.seq + BLACKLIST_BARS);
      }
    }
    if (orders.length > 0) {
      // Let the exits settle; replan on the next bar with fresh breadth.
      pendingTargets = null;
      lastRebalanceSeq = state.seq;
      return orders;
    }

    // 2) Buy phase of a rotation planned last bar (sell proceeds have landed).
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      let cash = state.cash;
      for (const [symbol, weight] of targets) {
        const targetValue = BigInt(Math.floor(weight * equity));
        const current = positionValue(state, symbol);
        if (targetValue <= current) continue;
        const room = state.weightRoom(symbol);
        let spend = targetValue - current;
        if (spend > room) spend = room;
        if (spend > cash) spend = cash;
        if (Number(spend) < MIN_TRADE_FRACTION * equity) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        cash -= spend;
      }
      return orders;
    }

    // 3) Scheduled rebalance: plan targets, sell what is no longer wanted or
    //    badly overweight now, and queue the buys for the next bar. If no
    //    sells are needed the buys can go out in this same reply.
    if (readings.length === 0 || state.seq - lastRebalanceSeq < REBALANCE_EVERY) return [];
    lastRebalanceSeq = state.seq;
    const targets = planTargets(state, readings);

    let sells = 0;
    for (const [symbol, pos] of state.positions) {
      const targetWeight = targets.get(symbol) ?? 0;
      const targetValue = targetWeight * equity;
      const current = Number(positionValue(state, symbol));
      if (targetWeight === 0) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sells++;
      } else if (current - targetValue > MIN_TRADE_FRACTION * equity * 1.6) {
        // Trim only clear overweights; sell the excess fraction of the holding.
        const excessFraction = (current - targetValue) / current;
        const qty = BigInt(Math.floor(Number(pos.qty) * excessFraction));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          sells++;
        }
      }
    }
    if (sells > 0) {
      pendingTargets = targets;
      return orders;
    }

    let cash = state.cash;
    for (const [symbol, weight] of targets) {
      const targetValue = BigInt(Math.floor(weight * equity));
      const current = positionValue(state, symbol);
      if (targetValue <= current) continue;
      const room = state.weightRoom(symbol);
      let spend = targetValue - current;
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (Number(spend) < MIN_TRADE_FRACTION * equity) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      cash -= spend;
    }
    return orders;
  },
});
