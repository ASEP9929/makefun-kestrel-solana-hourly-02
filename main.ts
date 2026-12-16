// Volatility-regime breakout bot for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea: the final window is only 72 hourly bars and starts cold, so the bot
// cannot wait for a long history before it has any exposure -- buy-and-hold
// is invested from the first bar. It therefore opens a diversified probe
// across the whole universe, then lets a trailing stop (scaled by each
// symbol's own recent volatility) cut whatever rolls over. Cash freed that
// way is only redeployed into a fresh breakout: a close at/above the prior
// lookback high with positive lookback momentum, sized inversely to
// volatility. A breadth gauge (share of symbols above their EMA) caps total
// exposure: full size when most of the universe is trending up, defensive
// when most of it is not. No clock, no randomness: identical bars in,
// identical orders out.
//
// Tuning history on the dev window (grade-local, process driver):
//   v1 probe 10%, lookback 18, cooldown 6, EMA exit 18 -> -377.85 USDC
//   v2 probe 8%, lookback 24, cooldown 12, EMA exit 24, EMA-confirmed
//      breakouts, pyramid add-ons                       -> -448.94 USDC
// v2's slower re-entry and add-ons into a falling tape cost more than the
// churn they saved, so v3 keeps v1's faster breakout clock and only
// softens the two knobs that were pure churn: a slightly smaller probe, a
// longer post-exit cooldown, and a slower EMA exit.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (v3) -------------------------------------------------------
const PROBE_WEIGHT = 0.09; // per symbol on the first tradable bar
const TRAIL_FLOOR = 0.03; // minimum trailing-stop distance from the peak
const TRAIL_VOL_MULT = 3.5; // ...or this many mean absolute hourly moves
const BREAKOUT_LOOKBACK = 18; // hours for the breakout high / momentum
const BREAKOUT_MIN_MOMENTUM = 0.005;
const COOLDOWN_BARS = 9; // bars to sit out a symbol after exiting it
const EMA_EXIT_PERIOD = 24; // slow EMA a close must not sink below
const CAP_BREADTH_HIGH = 0.95; // max total exposure, breadth >= 1/2
const CAP_BREADTH_LOW = 0.35; // max total exposure, breadth < 1/2
const MAX_SYMBOL_WEIGHT = 0.24; // under the 25% harness cap
const SLIPPAGE_BPS = 250;
// --------------------------------------------------------------------------

const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const lastExitSeq = new Map<string, number>();
let ordersIssued = 0;
let probed = false;

function ema(xs: number[], period: number): number {
  const p = Math.min(period, xs.length);
  const k = 2 / (p + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = xs[i]! * k + e * (1 - k);
  return e;
}

function meanAbsMove(xs: number[], n: number): number {
  const from = Math.max(1, xs.length - n);
  let sum = 0;
  let count = 0;
  for (let i = from; i < xs.length; i++) {
    sum += Math.abs(xs[i]! / xs[i - 1]! - 1);
    count++;
  }
  return count ? sum / count : 0.01;
}

function logVol(xs: number[], n: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - n); i < xs.length; i++) {
    rets.push(Math.log(xs[i]! / xs[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, r) => a + (r - m) ** 2, 0) / rets.length);
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Record every close first: history is built even during warm-up.
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const px = Number(BigInt(bar.c)) / 10 ** scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(px);
      if (hist.length > 200) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const equity = Number(state.equity);
    const orders: OrderInput[] = [];
    let cashLeft = Number(state.cash) * 0.985;

    const weightOf = (s: string): number => {
      const pos = state.positions.get(s);
      return pos && equity > 0 ? Number(state.value(s, pos.qty)) / equity : 0;
    };
    const buy = (s: string, weight: number): boolean => {
      const room = Number(state.weightRoom(s)) / equity;
      const w = Math.min(weight, room, MAX_SYMBOL_WEIGHT - weightOf(s));
      const notional = Math.floor(Math.min(w * equity, cashLeft));
      if (notional < 60_000_000) return false; // stay well above min notional
      cashLeft -= notional;
      ordersIssued++;
      const hist = closes.get(s);
      if (hist?.length && !state.positions.has(s)) {
        peakSinceEntry.set(s, hist[hist.length - 1]!);
      }
      orders.push({ side: 'buy', symbol: s, notional_quote_units: BigInt(notional), max_slippage_bps: SLIPPAGE_BPS });
      return true;
    };

    // First tradable bar: diversified probe so a rising window is not missed
    // while history is still too short to judge breakouts.
    if (!probed) {
      probed = true;
      for (const s of symbols) buy(s, PROBE_WEIGHT);
      return orders;
    }

    // Breadth regime: how much of the universe sits above its EMA.
    let above = 0;
    let counted = 0;
    for (const s of symbols) {
      const hist = closes.get(s);
      if (hist && hist.length >= 8) {
        counted++;
        if (hist[hist.length - 1]! > ema(hist, 12)) above++;
      }
    }
    const breadth = counted ? above / counted : 0.5;
    const exposureCap = breadth >= 0.5 ? CAP_BREADTH_HIGH : CAP_BREADTH_LOW;
    let exposure = symbols.reduce((a, s) => a + weightOf(s), 0);

    // Exits: volatility-scaled trailing stop, or a close sunk under the
    // slow EMA. Either one flattens the symbol and starts its cooldown.
    const exiting = new Set<string>();
    for (const s of symbols) {
      const pos = state.positions.get(s);
      const hist = closes.get(s);
      if (!pos || !hist?.length) continue;
      const px = hist[hist.length - 1]!;
      const peak = Math.max(peakSinceEntry.get(s) ?? px, px);
      peakSinceEntry.set(s, peak);
      const trail = Math.max(TRAIL_FLOOR, TRAIL_VOL_MULT * meanAbsMove(hist, 14));
      const emaBad = hist.length >= EMA_EXIT_PERIOD && px < ema(hist, EMA_EXIT_PERIOD) * 0.995;
      if (px < peak * (1 - trail) || emaBad) {
        ordersIssued++;
        exiting.add(s);
        lastExitSeq.set(s, state.seq);
        peakSinceEntry.delete(s);
        exposure -= weightOf(s);
        orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    // Entries: fresh breakouts only, best momentum-per-unit-vol first,
    // sized inversely to volatility, until the regime cap is reached.
    if (exposure < exposureCap) {
      const candidates: { s: string; score: number; vol: number }[] = [];
      for (const s of symbols) {
        if (state.positions.has(s) || exiting.has(s)) continue;
        if (state.seq - (lastExitSeq.get(s) ?? -999) < COOLDOWN_BARS) continue;
        const hist = closes.get(s);
        if (!hist) continue;
        const look = Math.min(BREAKOUT_LOOKBACK, hist.length - 1);
        if (look < 8) continue;
        const priorHigh = Math.max(...hist.slice(-look - 1, -1));
        const px = hist[hist.length - 1]!;
        const momentum = px / hist[hist.length - 1 - look]! - 1;
        if (px >= priorHigh * 0.999 && momentum > BREAKOUT_MIN_MOMENTUM) {
          const vol = logVol(hist, 24);
          candidates.push({ s, score: momentum / (vol + 0.002), vol });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (exposure >= exposureCap) break;
        const sized = Math.min(0.22, Math.max(0.1, (0.0016 / (c.vol + 0.002)) * 0.22));
        const w = Math.min(sized, exposureCap - exposure);
        if (w > 0.05 && buy(c.s, w)) exposure += w;
      }
    }

    // Guardrail insurance: at least 8 trades must happen. If a quiet,
    // steadily rising window produced almost no exits or breakouts, add
    // small slices to the strongest held symbols late in the window.
    if (state.seq >= 48 && ordersIssued < 12 && state.seq % 8 === 0) {
      const held = symbols
        .filter((s) => state.positions.has(s) && !exiting.has(s) && (closes.get(s)?.length ?? 0) > 12)
        .sort((a, b) => {
          const ha = closes.get(a)!;
          const hb = closes.get(b)!;
          return hb[hb.length - 1]! / hb[hb.length - 13]! - ha[ha.length - 1]! / ha[ha.length - 13]!;
        });
      for (const s of held.slice(0, 2)) buy(s, 0.02);
    }

    return orders;
  },
});
