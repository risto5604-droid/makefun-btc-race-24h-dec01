// Dip-core / bounce-sleeve / trend-rider BTC bot for
// btc-race-24h-20261201-1800 ("Race a BTC trading bot live for 24 hours").
//
// One asset (CBBTC/USDC), 1-minute bars, $1,000 paper, long only, one open
// position, fills at the next bar's open. The bot never reads the clock, the
// environment or any randomness: every decision is a pure function of the
// bars seen so far, so two runs on the same data produce identical orders.
//
// Strategy, in three legs that share the single position:
//
//   DIP CORE (the money leg): when the close falls a set distance below the
//   trailing 2-hour high AND the fall has slowed (a green bar, or the close
//   no lower than three bars ago), scale in with up to three tranches
//   (70% / 15% / 15% of equity at -0.6% / -1.2% / -2.0% below the high).
//   The whole core sells when the close reaches +5.0% above its average
//   entry, or -1.2% below it (hard stop, then a 60-bar cooldown). No new
//   core entries in the final 6 hours: a dip buy needs room for its
//   take-profit to print before the window closes.
//
//   BOUNCE SLEEVE (small, fast): after a sharp 15-minute drop (>= 0.5%)
//   that has started to bounce, a 12% slice buys the mean reversion, exits
//   at +1.0% or -0.5%, and rests 60 bars after each exit.
//
//   TREND RIDER (small, selective): only while the core is flat, when the
//   close sits above a rising 20-bar EMA that is itself above the 120-bar
//   EMA and the close is a fresh 120-bar high, a 10% slice rides the
//   momentum and trails out 0.3% below its peak, then rests 60 bars.
//
// Risk rules: never more than 100% of equity in the position; no trade
// smaller than its own round-trip cost (every buy is at least 1 USDC and
// sized against the latest close's pool depth, so its price impact stays
// far below the move it is trying to catch); every leg cools down after a
// stop-out before it may re-enter.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// All thresholds in basis points (10000 bps = 100%) unless noted.
const TRAIL_HIGH_BARS = 120; // 2-hour trailing reference for the dip core
const DIP_BPS = [60, 120, 200]; // tranche triggers below the trailing high
const DIP_SIZE_BPS = [7000, 1500, 1500]; // tranche sizes, share of equity
const DIP_RESET_BPS = 30; // dip below this: the dip episode is over
const CORE_TP_BPS = 500; // take profit above the core's average entry
const CORE_STOP_BPS = 120; // hard stop below the core's average entry
const STOP_COOLDOWN_BARS = 60;
const CORE_CUTOFF_BAR = 1080; // no new core entries in the final 6 hours

const BOUNCE_WIN_BARS = 15;
const BOUNCE_DROP_BPS = 50;
const BOUNCE_SIZE_BPS = 1200;
const BOUNCE_TP_BPS = 100;
const BOUNCE_STOP_BPS = 50;
const BOUNCE_COOLDOWN_BARS = 60;

const EMA_FAST_BARS = 20;
const EMA_SLOW_BARS = 120;
const TREND_HIGH_BARS = 120;
const TREND_SIZE_BPS = 1000;
const TREND_TRAIL_BPS = 30;
const TREND_COOLDOWN_BARS = 60;

const FAST_CUTOFF_BAR = 1260; // no new bounce/trend entries in the final 3 hours
const MAX_SLIPPAGE_BPS = 100; // 1%: fills move ~0.1%, so this rarely binds
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in raw quote units

type Leg = 'core' | 'bounce' | 'trend';
interface Lot {
  qty: bigint;
  entry: bigint;
}

const lots: Record<Leg, Lot[]> = { core: [], bounce: [], trend: [] };
// Buy orders sent last bar, in order, waiting for their fills to land so
// the lot can be recorded with its real filled quantity and price.
const pendingBuys: Leg[] = [];
// Sell orders sent last bar, in order, waiting for their fills so the lots
// can be shrunk by the real filled quantity.
const pendingSells: { leg: Leg; qty: bigint }[] = [];
const cooldownUntil: Record<Leg, number> = { core: -1, bounce: -1, trend: -1 };

const closes: bigint[] = [];
let barCount = 0;
let coreTranches = 0;
let emaFast: number | null = null;
let emaSlow: number | null = null;
let trendPeak = 0n;

function totalQty(leg: Leg): bigint {
  let q = 0n;
  for (const lot of lots[leg]) q += lot.qty;
  return q;
}

function avgEntry(leg: Leg): bigint {
  let q = 0n;
  let cost = 0n;
  for (const lot of lots[leg]) {
    q += lot.qty;
    cost += lot.qty * lot.entry;
  }
  return q === 0n ? 0n : cost / q;
}

function shrinkLots(leg: Leg, qty: bigint): void {
  let left = qty;
  while (left > 0n && lots[leg].length > 0) {
    const first = lots[leg][0]!;
    const take = left < first.qty ? left : first.qty;
    first.qty -= take;
    left -= take;
    if (first.qty === 0n) lots[leg].shift();
  }
}

function maxCloseBack(n: number): bigint {
  let m = 0n;
  const from = closes.length - n < 0 ? 0 : closes.length - n;
  for (let i = from; i < closes.length; i++) {
    if (closes[i]! > m) m = closes[i]!;
  }
  return m;
}

function ema(prev: number | null, price: number, bars: number): number {
  if (prev === null) return price;
  const k = 2 / (bars + 1);
  return prev + k * (price - prev);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // A minute the recorder missed has no bar: nothing to decide on.
    if (batch.bars.length === 0) return [];
    const close = BigInt(batch.bars[0]!.c);
    const n = closes.length;
    closes.push(close);
    barCount += 1;
    const bar = barCount - 1; // 0-based index of the bar being answered

    // Fold this batch's fills into the legs before deciding anything:
    // buys become lots at their filled quantity and price, sells shrink
    // their leg's lots by the filled quantity. A rejected order leaves
    // the lots untouched, so its exit condition simply fires again.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') pendingBuys.shift();
        else pendingSells.shift();
        continue;
      }
      if (fill.side === 'buy') {
        const leg = pendingBuys.shift();
        if (leg !== undefined) {
          lots[leg].push({ qty: BigInt(fill.qty), entry: BigInt(fill.price) });
        }
      } else {
        const sale = pendingSells.shift();
        if (sale !== undefined) shrinkLots(sale.leg, BigInt(fill.qty));
      }
    }

    const closeNum = Number(close);
    emaFast = ema(emaFast, closeNum, EMA_FAST_BARS);
    emaSlow = ema(emaSlow, closeNum, EMA_SLOW_BARS);

    if (n < 5 || state.warmingUp) return [];
    const prevClose = closes[n - 1]!;
    // The fall has slowed: a green bar, or the close no lower than 3 bars ago.
    const confirmed = close > prevClose || close >= closes[n - 3]!;
    const equity = state.equity;
    let cashLeft = state.cash;
    const orders: { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number }[] = [];

    const buy = (leg: Leg, sizeBps: number): void => {
      const notional = (BigInt(sizeBps) * equity) / 10000n;
      if (notional < MIN_NOTIONAL || notional > cashLeft) return;
      cashLeft -= notional;
      pendingBuys.push(leg);
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    };
    const sell = (leg: Leg, qty: bigint): void => {
      if (qty <= 0n) return;
      pendingSells.push({ leg, qty });
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    };

    // ---- DIP CORE: exits ----
    const coreQty = totalQty('core');
    if (coreQty > 0n) {
      const entry = avgEntry('core');
      if (close * 10000n >= entry * BigInt(10000 + CORE_TP_BPS)) {
        sell('core', coreQty);
        lots.core = [];
        coreTranches = 0;
      } else if (close * 10000n <= entry * BigInt(10000 - CORE_STOP_BPS)) {
        sell('core', coreQty);
        lots.core = [];
        coreTranches = 0;
        cooldownUntil.core = bar + STOP_COOLDOWN_BARS;
      }
    }

    // ---- DIP CORE: entries ----
    if (bar >= cooldownUntil.core && coreTranches < 3 && bar < CORE_CUTOFF_BAR) {
      const ref = maxCloseBack(TRAIL_HIGH_BARS);
      const dipBps = ((ref - close) * 10000n) / ref;
      if (dipBps < BigInt(DIP_RESET_BPS)) coreTranches = 0;
      if (dipBps >= BigInt(DIP_BPS[coreTranches]!) && confirmed) {
        buy('core', DIP_SIZE_BPS[coreTranches]!);
        coreTranches += 1;
      }
    }

    // ---- BOUNCE SLEEVE: exits, then entries ----
    const bounceQty = totalQty('bounce');
    if (bounceQty > 0n) {
      const entry = avgEntry('bounce');
      if (close * 10000n >= entry * BigInt(10000 + BOUNCE_TP_BPS)) {
        sell('bounce', bounceQty);
        lots.bounce = [];
        cooldownUntil.bounce = bar + BOUNCE_COOLDOWN_BARS;
      } else if (close * 10000n <= entry * BigInt(10000 - BOUNCE_STOP_BPS)) {
        sell('bounce', bounceQty);
        lots.bounce = [];
        cooldownUntil.bounce = bar + BOUNCE_COOLDOWN_BARS;
      }
    } else if (
      bar >= cooldownUntil.bounce &&
      n > BOUNCE_WIN_BARS &&
      bar < FAST_CUTOFF_BAR
    ) {
      const start = closes[n - BOUNCE_WIN_BARS]!;
      const dropBps = ((start - close) * 10000n) / start;
      if (dropBps >= BigInt(BOUNCE_DROP_BPS) && confirmed) {
        buy('bounce', BOUNCE_SIZE_BPS);
      }
    }

    // ---- TREND RIDER: exits, then entries (only while the core is flat) ----
    const trendQty = totalQty('trend');
    if (trendQty > 0n) {
      if (close > trendPeak) trendPeak = close;
      if (close * 10000n <= trendPeak * BigInt(10000 - TREND_TRAIL_BPS)) {
        sell('trend', trendQty);
        lots.trend = [];
        cooldownUntil.trend = bar + TREND_COOLDOWN_BARS;
      }
    } else if (
      bar >= cooldownUntil.trend &&
      totalQty('core') === 0n &&
      bar < FAST_CUTOFF_BAR &&
      emaFast !== null &&
      emaSlow !== null &&
      closeNum > emaFast &&
      emaFast > emaSlow &&
      close >= maxCloseBack(TREND_HIGH_BARS)
    ) {
      buy('trend', TREND_SIZE_BPS);
      trendPeak = close;
    }

    return orders as never;
  },
});
