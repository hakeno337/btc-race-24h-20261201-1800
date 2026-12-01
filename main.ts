// 24h regime bot for btc-race-24h-20261201-1800: trend + range + scalp, one shared
// long-only position in CBBTC/USDC, $1,000 paper, 1-minute bars.
//
// Design: a full-size round trip costs ~26 bps against a per-bar return sd of ~8 bps,
// so entries are slow and picky and exits slower and pickier. Three engines share one
// position: TREND rides a day-scale drift, RANGE fades a stretched 2h mean reversion,
// SCALP buys the bounce off the low on a falling tape only. A global brake flattens
// everything on a 10% drawdown from the equity peak (halving sizes for 240 bars) and
// stops opening risk entirely below 94% of starting capital.
//
// Deterministic: float64 indicators only, no clock, no environment, no randomness.
// Money in bigint quote units (1 USDC = 1,000,000 units); prices in the bar's raw
// integer units, used only as ratios, so no price scale is assumed anywhere.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units
const MAX_SLIPPAGE_BPS = 500;

// --- trend engine ---
const TREND_MIN_BARS = 210;
const TREND_STRONG = 0.016; // day return >= 1.6%
const TREND_WEAK = 0.009; // day return >= 0.9% held 60 bars
const TREND_FULL_DAY = 0.03; // day move at which trend takes full weight
const TREND_FULL_WEIGHT = 0.92;
const TREND_HALF_WEIGHT = 0.46;
const TREND_STOP = 0.012; // 1.2% catastrophe stop vs entry
const TREND_TRAIL_ARM = 0.025; // trailing stop arms once up 2.5%
const TREND_EXIT_BLOCK = 180; // bars after a trend exit before a new trend entry

// --- range engine ---
const RANGE_MIN_BARS = 180;
const RANGE_Z = -2.05;
const RANGE_RSI_MAX = 38;
const RANGE_FLAT_BPS = 0.0022; // |EMA12-EMA40| / price
const RANGE_MIGRATE_BPS = 0.0018; // 120-bar mean migration over 60 bars
const RANGE_MIN_SD = 0.0022; // range sd as a share of price
const RANGE_WEIGHT = 0.45;
const RANGE_TP = 0.005;
const RANGE_TIME_STOP = 90;

// --- scalp engine ---
const SCALP_MIN_BARS = 60;
const SCALP_GAP_BPS = 0.0025; // EMA12 below EMA40 by >= 25 bps
const SCALP_SLOPE_BPS = -0.0005; // slow EMA slope over 15 bars
const SCALP_RSI_MAX = 20;
const SCALP_BOUNCE_BPS = 0.003; // price >= 30 bps above its 60-bar low
const SCALP_WEIGHT = 0.18;
const SCALP_TP = 0.005;
const SCALP_STOP = 0.0045;
const SCALP_TIME_STOP = 30;

// --- global brake / cooldown ---
const BRAKE_DD = 0.1; // flatten + halve sizes for 240 bars
const BRAKE_HALF_BARS = 240;
const STOP_EQUITY = 0.94; // below 94% of start: flatten, stop opening risk
const COOL_BASE = 10; // bars after any exit
const COOL_PER_LOSS = 30; // extra bars per consecutive losing round trip
const COOL_MAX = 130;

// --- impact budgets (bps of depth) ---
const IMPACT_TREND_BPS = 12;
const IMPACT_SMALL_BPS = 6;

type Engine = 'trend' | 'range' | 'scalp';

// ---------------------------------------------------------------- indicators

/** EMA with warm-up: seeded by the mean of its first span of closes. */
class Ema {
  readonly span: number;
  private warm: number[] = [];
  value: number | null = null;
  constructor(span: number) {
    this.span = span;
  }
  push(close: number): void {
    if (this.value !== null) {
      this.value += (2 / (this.span + 1)) * (close - this.value);
      return;
    }
    this.warm.push(close);
    if (this.warm.length === this.span) {
      this.value = this.warm.reduce((a, x) => a + x, 0) / this.span;
    }
  }
}

/** Wilder RSI(14). */
class Rsi {
  private readonly period = 14;
  private changes: number[] = [];
  private avgGain: number | null = null;
  private avgLoss: number | null = null;
  value: number | null = null;
  push(close: number, prevClose: number | null): void {
    if (prevClose === null) return;
    const ch = close - prevClose;
    if (this.avgGain === null) {
      this.changes.push(ch);
      if (this.changes.length === this.period) {
        let g = 0;
        let l = 0;
        for (const c of this.changes) {
          g += Math.max(c, 0);
          l += Math.max(-c, 0);
        }
        this.avgGain = g / this.period;
        this.avgLoss = l / this.period;
        this.value = this.avgLoss === 0 ? 100 : 100 - 100 / (1 + this.avgGain / this.avgLoss);
      }
      return;
    }
    const gain = Math.max(ch, 0);
    const loss = Math.max(-ch, 0);
    this.avgGain = (this.avgGain * (this.period - 1) + gain) / this.period;
    this.avgLoss = (this.avgLoss * (this.period - 1) + loss) / this.period;
    this.value = this.avgLoss === 0 ? 100 : 100 - 100 / (1 + this.avgGain / this.avgLoss);
  }
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// ---------------------------------------------------------------- state

const closes: number[] = [];
const logRets: number[] = [];
const ema12 = new Ema(12);
const ema40 = new Ema(40);
const rsi = new Rsi();
/** Rolling 120-bar mean after each bar (aligned with closes). */
const mean120Hist: number[] = [];
/** EMA40 after each bar, null until seeded (aligned with closes). */
const ema40Hist: (number | null)[] = [];

let startEquity = 1_000_000_000n;
let equityPeak = 1_000_000_000n;
let engine: Engine | null = null;
let pendingEngine: Engine | null = null;
let pendingSince = -1;
let entryPrice = 0; // raw price units at entry
let entryCost = 0n; // quote units paid (fees included)
let entryBar = -1;
let peakClose = 0; // peak close since entry (trend trailing stop)
let trendArmed = false; // trailing stop armed once up >= 2.5%
let heldLastBatch = false;
let trendWeakBars = 0; // consecutive bars with day return >= 0.9%
let trendNegBars = 0; // consecutive bars with day return < 0 (while holding trend)
let cooldownUntil = -1;
let trendBlockedUntil = -1;
let brakeUntil = -1; // bars < this: sizes halved
let stopped = false; // equity < 94% of start: no more entries
let losses = 0; // consecutive losing round trips

function meanLast(k: number): number {
  const n = Math.min(k, closes.length);
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / n;
}

function sdLast(k: number): number {
  const n = Math.min(k, closes.length);
  const m = meanLast(k);
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - m;
    s += d * d;
  }
  return Math.sqrt(s / n);
}

/** sd of log returns over the last 90 bars. */
function perBarVol(): number {
  const n = Math.min(90, logRets.length);
  if (n < 2) return 0;
  let m = 0;
  for (let i = logRets.length - n; i < logRets.length; i++) m += logRets[i];
  m /= n;
  let s = 0;
  for (let i = logRets.length - n; i < logRets.length; i++) {
    const d = logRets[i] - m;
    s += d * d;
  }
  return Math.sqrt(s / n);
}

function minLast(k: number): number {
  const n = Math.min(k, closes.length);
  let m = closes[closes.length - 1];
  for (let i = closes.length - n; i < closes.length; i++) if (closes[i] < m) m = closes[i];
  return m;
}

/** Return over the last 360 bars, rate-scaled while fewer exist. */
function dayReturn(): number {
  const n = Math.min(360, closes.length - 1);
  if (n <= 0) return 0;
  const ret = closes[closes.length - 1] / closes[closes.length - 1 - n] - 1;
  return n < 360 ? ret * (360 / n) : ret;
}

/** Push one bar's close through every indicator. */
function pushBar(bar: Bar): number {
  const c = Number(bar.c);
  const prev = closes.length > 0 ? closes[closes.length - 1] : null;
  closes.push(c);
  if (prev !== null && prev > 0) logRets.push(Math.log(c / prev));
  ema12.push(c);
  ema40.push(c);
  ema40Hist.push(ema40.value);
  rsi.push(c, prev);
  mean120Hist.push(meanLast(120));
  return c;
}

// ---------------------------------------------------------------- sizing

/** Buy order for `weight` of equity, capped by depth impact, weight room and cash. */
function buyFor(state: BarsState, weight: number, impactCapBps: number): BuyInput | null {
  const depth = state.depthAt(SYMBOL);
  if (depth === null) return null;
  let minD = depth[0];
  for (const d of depth) if (d < minD) minD = d;
  let notional = (BigInt(Math.floor(weight * 10000)) * state.equity) / 10000n;
  const depthCap = (minD * BigInt(impactCapBps)) / 10000n;
  if (notional > depthCap) notional = depthCap;
  const room = state.weightRoom(SYMBOL);
  if (notional > room) notional = room;
  if (notional > state.cash) notional = state.cash;
  // Whole-USDC notionals only; keeps the depth cap honest to the round unit.
  notional -= notional % 1_000_000n;
  if (notional < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellAll(state: BarsState): SellInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// ---------------------------------------------------------------- exits

/** True when the held position (engine `engine`) exits on this close. */
function shouldExit(close: number, bar: number): boolean {
  if (engine === null || entryPrice <= 0) return false;
  const ret = close / entryPrice - 1;
  const vol = perBarVol();
  if (engine === 'trend') {
    if (ret <= -TREND_STOP) return true;
    if (ret >= TREND_TRAIL_ARM) trendArmed = true;
    if (trendArmed) {
      const trail = clamp(9 * vol, 0.03, 0.045);
      if (close <= peakClose * (1 - trail)) return true;
    }
    if (dayReturn() < 0) trendNegBars++;
    else trendNegBars = 0;
    if (trendNegBars >= 150) return true;
    return false;
  }
  if (engine === 'range') {
    if (ret >= RANGE_TP) return true;
    const sd = sdLast(120);
    const z = sd > 0 ? (close - meanLast(120)) / sd : 0;
    if (z >= -0.2) return true;
    const stop = clamp(3 * vol, 0.0075, 0.01);
    if (ret <= -stop) return true;
    if (bar - entryBar >= RANGE_TIME_STOP) return true;
    return false;
  }
  // scalp
  if (ret >= SCALP_TP) return true;
  if (ret <= -SCALP_STOP) return true;
  if (bar - entryBar >= SCALP_TIME_STOP) return true;
  return false;
}

// ---------------------------------------------------------------- entries

/** Weight (0 = no entry) the trend engine wants at this close. */
function trendWeight(close: number, bar: number): number {
  if (closes.length < TREND_MIN_BARS) return 0;
  if (bar <= trendBlockedUntil) return 0;
  const dayRet = dayReturn();
  const dayMean = meanLast(360);
  const strong = dayRet >= TREND_STRONG && close > dayMean * 1.002;
  const weak = dayRet >= TREND_WEAK && trendWeakBars >= 60 && close > dayMean * 1.004;
  if (!strong && !weak) return 0;
  // Vetoes: blow-off above the 60-bar mean; day rally inside a longer fall.
  if (close > meanLast(60) * 1.015) return 0;
  if (closes.length > 720 && close < closes[closes.length - 1 - 720]) return 0;
  const thresh = strong ? TREND_STRONG : TREND_WEAK;
  const frac = clamp((dayRet - thresh) / (TREND_FULL_DAY - thresh), 0, 1);
  return TREND_HALF_WEIGHT + (TREND_FULL_WEIGHT - TREND_HALF_WEIGHT) * frac;
}

/** Weight (0 = no entry) the range engine wants at this close. */
function rangeWeight(close: number): number {
  if (closes.length < RANGE_MIN_BARS) return 0;
  const m120 = meanLast(120);
  const sd = sdLast(120);
  if (sd <= 0) return 0;
  const z = (close - m120) / sd;
  if (z > RANGE_Z) return 0;
  if (rsi.value === null || rsi.value > RANGE_RSI_MAX) return 0;
  if (ema12.value === null || ema40.value === null) return 0;
  if (Math.abs(ema12.value - ema40.value) / close > RANGE_FLAT_BPS) return 0;
  const ago = mean120Hist.length > 60 ? mean120Hist[mean120Hist.length - 1 - 60] : null;
  if (ago === null) return 0;
  if (Math.abs(m120 - ago) / close > RANGE_MIGRATE_BPS) return 0;
  if (sd / close < RANGE_MIN_SD) return 0;
  return RANGE_WEIGHT;
}

/** Weight (0 = no entry) the scalp engine wants at this close. */
function scalpWeight(close: number): number {
  if (closes.length < SCALP_MIN_BARS) return 0;
  if (ema12.value === null || ema40.value === null) return 0;
  if ((ema40.value - ema12.value) / close < SCALP_GAP_BPS) return 0;
  const ago = ema40Hist.length > 15 ? ema40Hist[ema40Hist.length - 1 - 15] : null;
  if (ago === null) return 0;
  if ((ema40.value - ago) / close > SCALP_SLOPE_BPS) return 0;
  if (rsi.value === null || rsi.value > SCALP_RSI_MAX) return 0;
  if (close < minLast(60) * (1 + SCALP_BOUNCE_BPS)) return 0;
  return SCALP_WEIGHT;
}

// ---------------------------------------------------------------- run

await runBars({
  onHello(state) {
    startEquity = BigInt(state.hello.capital.quote_units);
    equityPeak = startEquity;
  },

  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    let close: number | null = null;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      close = pushBar(bar);
    }
    if (close === null) return orders; // no CBBTC bar this minute
    const bar = closes.length; // 1-based count of bars seen
    const c = close;

    // Track the day-return streaks every bar (entry condition for trend).
    if (dayReturn() >= TREND_WEAK) trendWeakBars++;
    else trendWeakBars = 0;

    // Settle round trips from the fills this batch reports.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.side !== 'sell' || fill.status !== 'filled') continue;
      if (entryCost > 0n) {
        const proceeds = BigInt(fill.notional_quote_units) - BigInt(fill.fee_quote_units);
        if (proceeds < entryCost) losses++;
        else losses = 0;
      }
    }

    const held = state.positions.get(SYMBOL);
    const holding = held !== undefined && held.qty > 0n;

    // A position that appeared: adopt it. Prefer the buy fill's own price for the
    // entry (cost/qty bakes the fee in); fall back to cost/qty at the scales.
    if (holding && !heldLastBatch) {
      const sym = state.symbols.get(SYMBOL);
      const buyFill = batch.fills.find(
        (f) => f.symbol === SYMBOL && f.side === 'buy' && f.status === 'filled',
      );
      if (buyFill !== undefined) {
        entryPrice = Number(buyFill.price);
      } else if (sym !== undefined) {
        entryPrice =
          (Number(held.cost) * 10 ** (sym.qty_scale + sym.price_scale)) /
          (Number(held.qty) * 10 ** state.hello.capital.quote_scale);
      }
      entryCost = held.cost;
      entryBar = bar;
      peakClose = c;
      trendArmed = false;
      trendNegBars = 0;
      engine = pendingEngine ?? engine;
      pendingEngine = null;
    }
    // A buy that never filled: drop its pending engine.
    if (pendingEngine !== null && !holding && bar > pendingSince + 1) pendingEngine = null;
    // A position that disappeared: an exit completed; start the cooldown.
    if (!holding && heldLastBatch) {
      cooldownUntil = bar + Math.min(COOL_MAX, COOL_BASE + COOL_PER_LOSS * losses);
      if (engine === 'trend') trendBlockedUntil = bar + TREND_EXIT_BLOCK;
      engine = null;
      entryPrice = 0;
      entryCost = 0n;
    }
    heldLastBatch = holding;

    // Global brake: track the equity peak, flatten on a 10% drawdown, stop below 94%.
    if (state.equity > equityPeak) equityPeak = state.equity;
    let flatten = false;
    if (!stopped && state.equity < (startEquity * 94n) / 100n) {
      stopped = true;
      flatten = true;
    } else if (equityPeak > 0n && bar > brakeUntil) {
      const dd = Number(equityPeak - state.equity) / Number(equityPeak);
      if (dd >= BRAKE_DD) {
        brakeUntil = bar + BRAKE_HALF_BARS;
        flatten = true;
      }
    }

    if (state.warmingUp) return orders;

    // Exits first: a held position leaves on its engine's rules, or on the brake.
    if (holding) {
      if (c > peakClose) peakClose = c;
      if (flatten || shouldExit(c, bar)) {
        const sell = sellAll(state);
        if (sell !== null) orders.push(sell);
      }
      return orders;
    }

    // No position: entries, in priority order, unless braked, cooling down or stopped.
    if (stopped || bar <= cooldownUntil) return orders;
    let weight = 0;
    let eng: Engine | null = null;
    let impactBps = IMPACT_TREND_BPS;
    const tw = trendWeight(c, bar);
    if (tw > 0) {
      weight = tw;
      eng = 'trend';
      impactBps = IMPACT_TREND_BPS;
    } else {
      const rw = rangeWeight(c);
      if (rw > 0) {
        weight = rw;
        eng = 'range';
        impactBps = IMPACT_SMALL_BPS;
      } else {
        const sw = scalpWeight(c);
        if (sw > 0) {
          weight = sw;
          eng = 'scalp';
          impactBps = IMPACT_SMALL_BPS;
        }
      }
    }
    if (eng === null || weight <= 0) return orders;
    if (bar < brakeUntil) weight *= 0.5; // halved sizes while the brake is on
    const buy = buyFor(state, weight, impactBps);
    if (buy !== null) {
      orders.push(buy);
      pendingEngine = eng;
      pendingSince = bar;
    }
    return orders;
  },
});
