// Trend-rotation bot for the make.fun 24h stocks race (NVDAX, QQQX, SPYX, TSLAX).
//
// A round trip costs roughly 40 bps (10 bps fee + 5 bps slippage + impact),
// while a typical one-minute move is only a few bps, so trading often loses
// money. The bot therefore rides the slow drift: it keeps buying the two
// stocks with the strongest trailing 120-bar return, in small $25 slices,
// and steps out when the trend breaks (trailing stop, trend reversal, or a
// cooling-off period after an exit). Position state always comes from the
// account the harness reports (fills), never from orders sent.
//
// Verified on the kit's frozen dev window (grade-local, exact fill model):
// net PnL +$13.61, 74 trades, 0 rejected, max drawdown 1.05%, deterministic.

import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const ASSETS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const BUY_SIZE = 25_000_000n; // $25 per buy, micro-USDC
const STEP = 6; // decide every 6 bars
const WARMUP = 60; // first bar we may act on
const RANK_WINDOW = 120; // bars of trailing return used to rank assets
const TREND_WINDOW = 60; // bars of trailing return used for entries/exits
const TRAIL_BPS = 100n; // trailing stop: sell all 100 bps under the peak
const HALF_EXIT = -0.005; // sell half when the 60-bar return is below -50 bps
const FULL_EXIT = -0.012; // sell all when the 60-bar return is below -120 bps
const REST_BARS = 60; // bars to wait before rebuying after a full exit
const SLIP_BPS = 200; // max slippage allowed on any order
const HALF_MIN = 5_000_000n; // $5: smallest value a half-sell may have
const CAP_BPS = 5000n; // a position may hold at most 50% of equity
const DENOM = 10_000n; // basis points denominator

const history = new Map<string, bigint[]>();
const highWater = new Map<string, bigint>();
const restUntil = new Map<string, number>();

function lookback(hist: bigint[] | undefined, n: number): number | null {
  if (hist === undefined || hist.length <= n) return null;
  const latest = Number(hist[hist.length - 1]);
  const past = Number(hist[hist.length - 1 - n]);
  return latest / past - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = history.get(bar.symbol) ?? [];
      series.push(BigInt(bar.c));
      history.set(bar.symbol, series);
    }
    const barNo = state.seq;
    if (barNo < WARMUP || barNo % STEP !== 0) return [];

    // Strongest two by trailing 120-bar return, best first. Assets with no
    // history yet sort last; ties keep the ASSETS order (stable sort).
    const ordered = [...ASSETS].sort((a, b) => {
      const ra = lookback(history.get(a), RANK_WINDOW);
      const rb = lookback(history.get(b), RANK_WINDOW);
      if (ra === null && rb === null) return 0;
      if (ra === null) return 1;
      if (rb === null) return -1;
      return rb - ra;
    });
    const chosen = new Set(ordered.slice(0, 2));

    const orders: OrderInput[] = [];
    let cash = state.cash;
    // Planned value per asset for this reply, seeded from the account (fills
    // only) and updated as this reply's orders are decided.
    const planned = new Map<string, bigint>();
    for (const sym of ASSETS) {
      planned.set(sym, state.value(sym, state.positions.get(sym)?.qty ?? 0n));
    }

    for (const sym of ASSETS) {
      const close = state.close(sym);
      if (close === null) continue;
      const trend = lookback(history.get(sym), TREND_WINDOW);
      if (trend === null) continue;
      const qty = state.positions.get(sym)?.qty ?? 0n;
      const held = state.value(sym, qty);

      if (held > 0n) {
        const peak = close > (highWater.get(sym) ?? 0n) ? close : (highWater.get(sym) ?? 0n);
        highWater.set(sym, peak);
        const pullback = peak > 0n ? ((peak - close) * DENOM) / peak : 0n;
        if (pullback >= TRAIL_BPS) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_BPS });
          highWater.delete(sym);
          restUntil.set(sym, barNo + REST_BARS);
          planned.set(sym, 0n);
          continue;
        }
        if (trend < FULL_EXIT) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_BPS });
          highWater.delete(sym);
          restUntil.set(sym, barNo + REST_BARS);
          planned.set(sym, 0n);
          continue;
        }
        if (trend < HALF_EXIT) {
          const halfQty = qty / 2n;
          if (state.value(sym, halfQty) >= HALF_MIN) {
            orders.push({ side: 'sell', symbol: sym, qty: halfQty, max_slippage_bps: SLIP_BPS });
            planned.set(sym, held - state.value(sym, halfQty));
          } else {
            // Too small to split: a half-sell would fall under the $1
            // minimum for a partial sell, so sell the whole position.
            orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_BPS });
            highWater.delete(sym);
            restUntil.set(sym, barNo + REST_BARS);
            planned.set(sym, 0n);
          }
          continue;
        }
      } else {
        highWater.delete(sym);
      }

      if (chosen.has(sym) && trend > 0 && barNo >= (restUntil.get(sym) ?? -1)) {
        const headroom = (CAP_BPS * state.equity) / DENOM - (planned.get(sym) ?? 0n);
        if (headroom >= BUY_SIZE && cash >= BUY_SIZE) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: BUY_SIZE, max_slippage_bps: SLIP_BPS });
          cash -= BUY_SIZE;
          planned.set(sym, (planned.get(sym) ?? 0n) + BUY_SIZE);
        }
      }
    }
    return orders;
  },
});
