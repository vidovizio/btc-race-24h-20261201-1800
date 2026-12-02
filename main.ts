// make.fun — btc-race-24h-20261201-1800
// Regime trend bot on cbBTC/USDC 1m bars: EMA(100/300) regime filter, 5-tranche entries
// paced across bars after an up-cross, 5-tranche exits after a down-cross, plus a
// trailing stop, a profit lock and a hard stop to defend open equity.
//
// Protocol: agent-fun/bars-replay/v1 (see vendor/makefun-bars.ts).

import { runBars, BarsState, type BuyInput, type SellInput, type Batch } from './vendor/makefun-bars.ts';

// =========================== Tunable parameters ===========================
const FAST_SPAN = 100;      // fast EMA span (bars)
const SLOW_SPAN = 300;      // slow EMA span (bars) — regime filter
const N_BUY = 5;            // entry tranches per up-trend
const N_SELL = 5;           // blow-off tranches per down-trend
const BUY_SPREAD = 3;       // bars between entry tranches
const SELL_SPREAD = 4;      // bars between exit tranches
const TRAIL_PCT = 0.025;    // trailing stop: 2.5% below the running high
const LOCK_AT = 0.015;      // arm the profit lock once up 1.5% over avg entry
const LOCK_GIVE = 0.004;    // and let it give back 0.4% before firing
const HARD_PCT = 0.025;     // hard stop: 2.5% below average entry
const BUY_SLIP_BPS = 300;   // permissive slippage cap on entries
const SELL_SLIP_BPS = 10_000; // market exits

const SYMBOL = 'CBBTC';
const PRICE_TO_USD = 100_000;   // 10^price_scale (price_scale = 5)
const CAPITAL_UNITS = 1_000_000_000n; // 1000 USDC at quote_scale 6
const MIN_NOTIONAL = 1_000_000n;      // 1 USDC

// =========================== Indicators ===========================
class EMA {
  private readonly k: number;
  private value: number | null = null;
  constructor(span: number) { this.k = 2 / (span + 1); }
  update(x: number): number {
    this.value = this.value === null ? x : this.value + this.k * (x - this.value);
    return this.value;
  }
  get(): number | null { return this.value; }
}

// =========================== Session state ===========================
const fast = new EMA(FAST_SPAN);
const slow = new EMA(SLOW_SPAN);

const buySchedule = new Set<number>();
const sellSchedule = new Set<number>();

let prevRegimeUp = false;
let sawFirstRegime = false;

let tranchesFilled = 0;  // entries filled in the current up-leg
let highWater = 0;       // highest close since the first entry filled
let trailLevel = 0;      // current trailing stop price (USD)
let lockLevel = 0;       // profit-lock stop price (USD, 0 = unarmed)
let avgEntryUsd = 0;     // average entry price (USD)

function resetPositionState(): void {
  tranchesFilled = 0;
  highWater = 0;
  trailLevel = 0;
  lockLevel = 0;
  avgEntryUsd = 0;
}

// =========================== Strategy ===========================
function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  const seq = batch.seq;
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];

  const close = Number(bar.c) / PRICE_TO_USD;
  const ef = fast.update(close);
  const es = slow.update(close);
  const regimeUp = ef > es;

  // --- regime cross detection (from bar 0) ---
  if (!sawFirstRegime) {
    prevRegimeUp = regimeUp;
    sawFirstRegime = true;
  } else if (regimeUp && !prevRegimeUp) {
    // UP cross: schedule N_BUY buys starting next bar
    for (let t = 0; t < N_BUY; t++) buySchedule.add(seq + 1 + t * BUY_SPREAD);
  } else if (!regimeUp && prevRegimeUp) {
    // DOWN cross: schedule N_SELL sells starting next bar
    for (let t = 0; t < N_SELL; t++) sellSchedule.add(seq + 1 + t * SELL_SPREAD);
  }
  prevRegimeUp = regimeUp;

  const pos = state.positions.get(SYMBOL);
  const holding = pos !== undefined && pos.qty > 0n;

  // --- manage an open position: stops first ---
  if (holding) {
    if (avgEntryUsd === 0) {
      // cost in quote units (6dp); qty in 1e8 units → price in USD
      avgEntryUsd = (Number(pos!.cost) / 1e6) / (Number(pos!.qty) / 1e8);
    }
    if (close > highWater) highWater = close;

    if (lockLevel === 0 && avgEntryUsd > 0 && close >= avgEntryUsd * (1 + LOCK_AT)) {
      lockLevel = avgEntryUsd * (1 + LOCK_AT - LOCK_GIVE);
    }
    const t = highWater * (1 - TRAIL_PCT);
    if (t > trailLevel) trailLevel = t;

    const hardLevel = avgEntryUsd > 0 ? avgEntryUsd * (1 - HARD_PCT) : 0;
    const stopLevel = Math.max(trailLevel, lockLevel, hardLevel);
    if (stopLevel > 0 && close <= stopLevel) {
      resetPositionState();
      return [{ side: 'sell', symbol: SYMBOL, qty: pos!.qty, max_slippage_bps: SELL_SLIP_BPS }];
    }
  }

  const orders: (BuyInput | SellInput)[] = [];

  // --- scheduled entry tranches (sized off live equity so winners compound) ---
  if (buySchedule.has(seq) && regimeUp && tranchesFilled < N_BUY) {
    const budget = holding ? state.equity - pos!.cost : state.equity;
    const raw = budget > 0n ? budget / BigInt(N_BUY - tranchesFilled) : CAPITAL_UNITS / BigInt(N_BUY);
    const notional = raw < MIN_NOTIONAL ? MIN_NOTIONAL : raw;
    if (notional >= MIN_NOTIONAL && state.cash >= notional) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: BUY_SLIP_BPS });
      tranchesFilled += 1;
    }
  }

  // --- scheduled exit tranches ---
  if (sellSchedule.has(seq) && holding) {
    const sellQty = pos!.qty / BigInt(N_SELL);
    if (sellQty > 0n) {
      orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: SELL_SLIP_BPS });
    }
  }

  return orders;
}

function onDone(state: BarsState): void {
  console.error(`final equity ${state.equity} quote units`);
}

await runBars({ onBatch, onDone });