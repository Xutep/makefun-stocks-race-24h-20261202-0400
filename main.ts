// Core-plus-momentum bot for the xStocks 24h race (agent-fun/bars-replay/v1).
//
// Idea, in one paragraph: the four xStocks drift up slowly on average and the
// volatile names (NVDAX, TSLAX) make the biggest hourly moves, while a full
// round trip costs about 30 bps in fee plus modelled slippage, so frequent
// trading on 1-minute noise loses money. This bot therefore holds a quiet
// core — 20% of equity in each of the four assets from the first batch, held
// to the end — and only trades tactically on top of it: when a volatile
// asset's 60-bar (one-hour) return tops +0.6% it buys another 20% of equity
// in that asset, and it exits that tactical leg when the 60-bar return turns
// negative, when the close trails 1.5% off its peak since entry, or after
// 180 bars. Everything is a pure function of the bars seen so far: no clock,
// no environment, no randomness, so two runs answer byte for byte alike.
//
// Money is kept in integers (micro-USDC for cash, raw token units for
// quantities); only the signal math (returns, EMA-free momentum) uses
// floats, which are deterministic IEEE-754 in Node.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
/** Share of equity bought in each asset on the first tradable batch. */
const CORE_FRAC_NUM = 20n;
const CORE_FRAC_DEN = 100n;
/** Share of equity a tactical leg buys. */
const TAC_FRAC_NUM = 20n;
const TAC_FRAC_DEN = 100n;
/** Momentum lookback in bars (60 one-minute bars = one hour). */
const MOM_BARS = 60;
/** Enter a tactical leg when the 60-bar return beats this. */
const MOM_ENTER = 0.006;
/** Longest a tactical leg is held, in bars. */
const MAX_HOLD_BARS = 180;
/** Trailing stop: exit when the close is this far below its peak since entry. */
const TRAIL_STOP = 0.015;
/** Slippage budget for every order, in bps (1-minute moves stay far below it). */
const MAX_SLIP_BPS = 300;
/** Minimum buy notional, 1 USDC in micro-USDC. */
const MIN_NOTIONAL = 1_000_000n;
/** Assets whose hourly momentum is traded tactically (the volatile names). */
const TAC_SYMBOLS = ['NVDAX', 'TSLAX'] as const;

// ------------------------------------------------------------- per-symbol state
interface TacLeg {
  active: boolean;
  entrySeq: number;
  peakClose: number;
  qty: bigint;
}

interface SymState {
  /** Closes in USDC per token (float), oldest first. */
  closes: number[];
  /** Quantity of the core leg, in raw token units, once its buy has filled. */
  coreQty: bigint;
  coreBought: boolean;
  tac: TacLeg;
}

const syms = new Map<string, SymState>();

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      coreQty: 0n,
      coreBought: false,
      tac: { active: false, entrySeq: -1, peakClose: 0, qty: 0n },
    };
    syms.set(symbol, s);
  }
  return s;
}

/** 60-bar return ending at the latest close, or null when history is short. */
function momentum60(s: SymState): number | null {
  const c = s.closes;
  const n = c.length;
  if (n <= MOM_BARS) return null;
  const now = c[n - 1]!;
  const then = c[n - 1 - MOM_BARS]!;
  if (then <= 0) return null;
  return (now - then) / then;
}

// ---------------------------------------------------------------------- bot
await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold the fills of the previous batch into the ledgers first: a fill
    // tells us exactly how much of each leg we now hold.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const s = symState(f.symbol);
      if (f.client_id.startsWith('core-')) {
        s.coreQty += BigInt(f.qty);
        s.coreBought = true;
      } else if (f.client_id.startsWith('tac-')) {
        if (f.side === 'buy') s.tac.qty += BigInt(f.qty);
        else s.tac.qty -= BigInt(f.qty);
      }
    }

    // Record this batch's closes (prices arrive at each symbol's price_scale).
    for (const b of batch.bars) {
      const s = symState(b.symbol);
      const scale = state.symbols.get(b.symbol)?.price_scale ?? 7;
      s.closes.push(Number(b.c) / 10 ** scale);
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const firstTradable = state.seq === state.warmupBars;

    // ---- core: 20% of equity in every asset, once, on the first batch.
    if (firstTradable) {
      for (const symbol of state.symbols.keys()) {
        const notional = (state.equity * CORE_FRAC_NUM) / CORE_FRAC_DEN;
        if (notional >= MIN_NOTIONAL) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIP_BPS,
            client_id: `core-${symbol}`,
          });
        }
      }
      return orders;
    }

    // ---- tactical legs on the volatile names.
    const desiredBuys: { symbol: string; notional: bigint }[] = [];
    for (const symbol of TAC_SYMBOLS) {
      const s = symState(symbol);
      const c = s.closes;
      if (c.length === 0) continue;
      const latest = c[c.length - 1]!;
      const mom = momentum60(s);

      if (s.tac.active) {
        // Track the peak close since entry for the trailing stop.
        if (latest > s.tac.peakClose) s.tac.peakClose = latest;
        const heldBars = state.seq - s.tac.entrySeq;
        const trailHit = latest < s.tac.peakClose * (1 - TRAIL_STOP);
        const momentumGone = mom !== null && mom < 0;
        const tooLong = heldBars >= MAX_HOLD_BARS;
        if (trailHit || momentumGone || tooLong) {
          const held = state.positions.get(symbol)?.qty ?? 0n;
          const qty = s.tac.qty > 0n ? (s.tac.qty < held ? s.tac.qty : held) : 0n;
          if (qty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty,
              max_slippage_bps: MAX_SLIP_BPS,
              client_id: `tacx-${symbol}-${state.seq}`,
            });
          }
          s.tac.active = false;
          s.tac.qty = 0n;
          s.tac.peakClose = 0;
        }
      } else if (mom !== null && mom > MOM_ENTER) {
        // A fresh one-hour surge: buy the tactical leg.
        const notional = (state.equity * TAC_FRAC_NUM) / TAC_FRAC_DEN;
        if (notional >= MIN_NOTIONAL) {
          desiredBuys.push({ symbol, notional });
        }
      }
    }

    // Buys of one reply may together spend at most the cash on hand, so
    // scale the desired buys down proportionally when they exceed it.
    let total = 0n;
    for (const b of desiredBuys) total += b.notional;
    if (total > 0n) {
      const spendable = (state.cash * 9n) / 10n;
      for (const b of desiredBuys) {
        const notional = total > spendable ? (b.notional * spendable) / total : b.notional;
        if (notional < MIN_NOTIONAL) continue;
        orders.push({
          side: 'buy',
          symbol: b.symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIP_BPS,
          client_id: `tac-${b.symbol}-${state.seq}`,
        });
        const s = symState(b.symbol);
        s.tac.active = true;
        s.tac.entrySeq = state.seq;
        s.tac.peakClose = s.closes[s.closes.length - 1]!;
        s.tac.qty = 0n;
      }
    }

    return orders;
  },
});
