// Free Solana Hourly Bars Sprint entry: concentrated cross-sectional momentum, long only.
//
// The final window is only 72 hourly bars with no warm-up, so the strategy must decide from the
// first closes it sees and cannot wait for long indicators to seed. It ranks the universe every
// bar by a volatility-penalised momentum score and holds at most four names at the 25% weight
// cap, so a confirmed uptrend is held at full investment while a falling market is mostly cash
// (the buy-and-hold baseline it must beat is always fully invested, equal weight).
//
//   - Score per symbol: 0.5*ret(6h) + 0.3*ret(12h) + 0.2*ret(24h) - 0.5*sigma(12h hourly log
//     returns). Early in the window each horizon truncates to the closes available, so the score
//     is live from the second bar. Only closes are used; a missing bar adds nothing.
//   - Entry: top-4 by score, score above +0.6% (a real move, not noise: round-trip fees plus
//     slippage are ~30bps), and either the median symbol's 12h return is above -2% or the
//     symbol's own 12h return is positive (no catching knives in a broad sell-off).
//   - Exit (whole position, filled next open): it falls out of the wanted set after a 2-bar
//     minimum hold, or it is 6% under its cost (fees included), or 8% under its highest close
//     since entry (trailing stop). A 2-bar cooldown after any trade in a symbol damps churn.
//     (A hysteresis variant that kept slipping holdings was tried against the dev window and
//     graded worse, so rotation stays prompt.)
//   - Sizing: buys target the 25% weight cap, limited by cash on hand (sell proceeds land at
//     the next open and fund later buys, never the same reply); a buy under 10% of equity is
//     deferred rather than opened as a stub. Held positions that fell well under target while
//     still wanted are topped up toward the cap when cash frees up.
//   - Guardrail: the harness wants at least 8 trades. Momentum rotation normally clears that
//     easily; if fills are still short late in the window, the weakest holding is sold once so
//     the count is met without distorting the strategy earlier.
//   - Deterministic: float64 arithmetic on the closes only, universe order breaks every tie,
//     no clock, no randomness, no network, no files.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_HOLDINGS = 4;
const ENTRY_SCORE = 0.006;
const REGIME_FLOOR = -0.02;
const STOP_LOSS = 0.94; // sell at or under 94% of cost
const TRAILING_STOP = 0.92; // sell at or under 92% of the peak close since entry
const COOLDOWN_BARS = 2;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 500;

interface Series {
  closes: number[];
  peak: number; // highest close since the current position was opened (0 = flat)
  enteredSeq: number;
  lastTradeSeq: number;
}

const series = new Map<string, Series>();
let fills = 0;
let forcedSaleDone = false;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0, enteredSeq: -1, lastTradeSeq: -100 };
    series.set(symbol, s);
  }
  return s;
}

function ret(closes: number[], hours: number): number {
  const i = closes.length - 1;
  const j = Math.max(0, i - hours);
  return i > j ? closes[i]! / closes[j]! - 1 : 0;
}

function score(closes: number[]): { score: number; ret12: number } {
  const rets: number[] = [];
  for (let k = Math.max(1, closes.length - 12); k < closes.length; k++) {
    rets.push(Math.log(closes[k]! / closes[k - 1]!));
  }
  let sigma = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
    sigma = Math.sqrt(rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length);
  }
  const ret12 = ret(closes, 12);
  return { score: 0.5 * ret(closes, 6) + 0.3 * ret12 + 0.2 * ret(closes, 24) - 0.5 * sigma, ret12 };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      fills++;
      const s = seriesFor(fill.symbol);
      s.lastTradeSeq = state.seq;
      if (fill.side === 'buy') {
        s.enteredSeq = state.seq;
        s.peak = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : 0;
      } else {
        s.peak = 0;
        s.enteredSeq = -1;
      }
    }
    const fresh = new Set<string>();
    for (const bar of batch.bars as Bar[]) {
      const s = seriesFor(bar.symbol);
      const close = Number(bar.c);
      s.closes.push(close);
      if (s.peak > 0 && close > s.peak) s.peak = close;
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => fresh.has(s));
    const scored = symbols
      .map((symbol) => ({ symbol, ...score(seriesFor(symbol).closes) }))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const ret12s = scored.map((x) => x.ret12).sort((a, b) => a - b);
    const median12 = ret12s.length > 0 ? ret12s[Math.floor(ret12s.length / 2)]! : 0;
    const wanted = scored
      .slice(0, MAX_HOLDINGS)
      .filter((x) => x.score > ENTRY_SCORE && (median12 > REGIME_FLOOR || x.ret12 > 0))
      .map((x) => x.symbol);
    const wantedSet = new Set(wanted);
    const scoreOf = new Map(scored.map((x) => [x.symbol, x.score]));

    const sells: SellInput[] = [];
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = seriesFor(symbol);
      const close = s.closes[s.closes.length - 1]!;
      const value = state.value(symbol, held.qty);
      const stopHit = Number(value) <= Number(held.cost) * STOP_LOSS;
      const trailHit = s.peak > 0 && close <= s.peak * TRAILING_STOP;
      const rotatedOut = !wantedSet.has(symbol) && state.seq - s.enteredSeq >= COOLDOWN_BARS;
      if (stopHit || trailHit || rotatedOut) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // Guardrail insurance: if fills are still under the 8-trade minimum well into the window,
    // sell the weakest holding once (it may be re-bought later if it still qualifies).
    if (!forcedSaleDone && fills + sells.length < 8 && state.seq >= 44 && state.positions.size > sells.length) {
      const heldSymbols = symbols
        .filter((s) => state.positions.has(s) && !sells.some((x) => x.symbol === s))
        .sort((a, b) => (scoreOf.get(a) ?? 0) - (scoreOf.get(b) ?? 0));
      const weakest = heldSymbols[0];
      if (weakest !== undefined) {
        sells.push({ side: 'sell', symbol: weakest, qty: state.positions.get(weakest)!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        forcedSaleDone = true;
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const selling = new Set(sells.map((x) => x.symbol));
    let room = MAX_HOLDINGS - [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    let cash = state.cash;
    const target = state.equity / BigInt(MAX_HOLDINGS);
    for (const symbol of wanted) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const s = seriesFor(symbol);
      if (state.seq - s.lastTradeSeq < COOLDOWN_BARS) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined && !selling.has(symbol)) {
        // Top up a wanted holding that sits well under target once cash has freed up.
        const value = state.value(symbol, held.qty);
        if (value * 5n >= target * 3n) continue;
        let slice = target - value;
        const weightRoom = state.weightRoom(symbol);
        if (weightRoom < slice) slice = weightRoom;
        if (cash < slice) slice = cash;
        if (slice < minNotional || slice * 20n < state.equity) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS });
        cash -= slice;
        continue;
      }
      if (held !== undefined || room <= 0) continue;
      let slice = target;
      const weightRoom = state.weightRoom(symbol);
      if (weightRoom < slice) slice = weightRoom;
      if (cash < slice) slice = cash;
      if (slice < minNotional || slice * 10n < state.equity) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
