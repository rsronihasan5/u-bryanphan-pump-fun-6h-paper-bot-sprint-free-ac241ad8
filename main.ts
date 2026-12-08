// Pump.fun 6H Paper Bot Sprint — "Small-first-trade scalper" (v1).
//
// Strategy, from studying the dev window (1,222 coins, 2026-11-02/03):
//   - A coin's price spikes in its first 1-2 slots after creation, then decays
//     back toward its creation price over ~10 minutes. Buying after a big
//     first trade means buying the top: the fill lands 2 slots later, ~10-30%
//     above the signal price, and the decay eats the trade.
//   - The exception is coins whose FIRST trade is small (0.50-1.25 SOL): the
//     opening jump is modest, the fill premium is only ~6%, the decay is
//     gentle (median -3% at +150 slots), and the coin still has room to run.
//     On dev data that cohort is the only one with positive expectancy.
//   - So: enter ONLY a coin whose first trade is a buy of 0.50-1.25 SOL,
//     at the first batch where the size cap lets us buy >= 0.01 SOL (the
//     guardrail round-trip minimum), within 750 slots of creation. Stake
//     0.30 SOL (capped at 1% of real reserves). Never re-enter a coin.
//   - Exit: take profit at +18% over the filled entry price, or after
//     200 slots, whichever comes first. No stop-loss: the price floor at the
//     creation price bounds the downside, and a stop-loss tested worse.
//   - Max 5 open positions (harness cap), at most one buy per coin.
//
// v2 retune (after v1 graded +0.639 SOL on dev): stake 0.30 -> 0.40 SOL and
// timeout 150 -> 200 slots. The offline harness-faithful simulator put v2 at
// about +0.97 SOL over the 24 h dev window (vs +0.82 for v1), positive in
// all four 6-hour slices, with the worst slice only -0.01 SOL at the v1
// settings and +0.03 at v2's.
//
// Determinism: no randomness, no clock, no environment reads. All iteration
// is in batch order or sorted by mint; all price maths is exact BigInt
// cross-multiplication. The two graded executions must match byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, Batch, Order } from './vendor/makefun-bot.ts';

// ---- tuned parameters (see README for how each was chosen) ----
const STAKE_LAMPORTS = 400_000_000n; // 0.40 SOL per coin (before the 1% cap)
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: guardrail round-trip minimum
const FIRST_TRADE_MIN = 500_000_000n; // 0.50 SOL
const FIRST_TRADE_MAX = 1_250_000_000n; // 1.25 SOL (exclusive)
const ENTRY_WINDOW_SLOTS = 750; // ~5 minutes after creation
const TAKE_PROFIT_NUM = 118n; // +18%
const TAKE_PROFIT_DEN = 100n;
const TIMEOUT_SLOTS = 200; // ~80 s after the fill
const MAX_SLIPPAGE_BPS = 10_000; // wide open: never lose a fill to slippage

interface CoinInfo {
  /** Slot of the CreateEvent; -1 when the coin was first seen via a trade. */
  createdSlot: number;
  /** Size of the first TradeEvent seen for the mint (lamports), null until seen. */
  firstTradeSol: bigint | null;
  firstTradeIsBuy: boolean;
  /** A buy has been sent (or the coin was ruled out); cleared on a failed buy. */
  decided: boolean;
}

interface Held {
  /** Slot the buy filled at (from the fill record). */
  entrySlot: number;
  /** Cost in lamports of the filled buy (from the account). */
  entryCost: bigint;
  /** Tokens held from the filled buy (from the account). */
  entryTokens: bigint;
}

const coins = new Map<string, CoinInfo>();
const held = new Map<string, Held>();

function buyPending(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function sellPending(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): Order[] {
    const orders: Order[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- 1. Fold in this batch's fills -------------------------------------
    // (applyBatch already removed them from state.pending and updated the
    // account; here we maintain our own entry bookkeeping.)
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue; // harness closes, not ours
      const info = coins.get(f.mint);
      if (f.side === 'buy' && (f.status === 'rejected' || f.status === 'failed')) {
        // The buy did not land: allow a retry while the entry window is open.
        if (info !== undefined) info.decided = false;
        held.delete(f.mint);
      } else if (f.side === 'buy' && f.status === 'filled') {
        const pos = state.positions.get(f.mint);
        if (pos !== undefined && pos.token_amount > 0n) {
          held.set(f.mint, { entrySlot: f.slot, entryCost: pos.cost_lamports, entryTokens: pos.token_amount });
        }
      } else if (f.side === 'sell' && f.status === 'filled') {
        held.delete(f.mint);
      }
    }
    // Drop records for positions the harness closed out from under us
    // (curve completed, or the end-of-data flatten).
    for (const mint of [...held.keys()].sort()) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // --- 2. Track creates and first trades ---------------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info = coins.get(e.mint);
        if (info === undefined) {
          coins.set(e.mint, { createdSlot: e.slot, firstTradeSol: null, firstTradeIsBuy: false, decided: false });
        } else if (info.createdSlot === -1) {
          info.createdSlot = e.slot;
        }
      } else if (e.event === 'TradeEvent') {
        let info = coins.get(e.mint);
        if (info === undefined) {
          // First seen via a trade: the true first trade is unknown, so this
          // coin can never pass the first-trade filter. Rule it out.
          coins.set(e.mint, { createdSlot: -1, firstTradeSol: BigInt(e.sol_amount), firstTradeIsBuy: e.is_buy, decided: true });
          continue;
        }
        if (info.firstTradeSol === null) {
          info.firstTradeSol = BigInt(e.sol_amount);
          info.firstTradeIsBuy = e.is_buy;
        }
      }
    }

    // --- 3. Exits: take profit +18% or 150 slots after the fill ------------
    const heldMints = [...state.positions.keys()].sort();
    for (const mint of heldMints) {
      const pos = state.positions.get(mint)!;
      let rec = held.get(mint);
      if (rec === undefined) {
        // Fallback: position appeared without a fill we recorded.
        rec = { entrySlot: state.slot, entryCost: pos.cost_lamports, entryTokens: pos.token_amount };
        held.set(mint, rec);
      } else if (rec.entryTokens !== pos.token_amount || rec.entryCost !== pos.cost_lamports) {
        // Position changed (a second fill); re-base on the account.
        rec.entryCost = pos.cost_lamports;
        rec.entryTokens = pos.token_amount;
      }
      if (sellPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
      // TP hit iff vq/vt >= 1.18 * entryCost/entryTokens, in exact BigInt.
      const tpHit =
        curve.virtual_quote_reserves * rec.entryTokens * TAKE_PROFIT_DEN >=
        rec.entryCost * curve.virtual_token_reserves * TAKE_PROFIT_NUM;
      const timedOut = state.slot - rec.entrySlot >= TIMEOUT_SLOTS;
      if (tpHit || timedOut) {
        if (orders.length >= caps.max_orders_per_batch) continue;
        if (free < tx) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        free -= tx;
      }
    }

    // --- 4. Entries: small first trade, first cap-feasible batch -----------
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const mint = e.mint;
      const info = coins.get(mint);
      if (info === undefined || info.decided || info.createdSlot < 0) continue;
      if (info.firstTradeSol === null || !info.firstTradeIsBuy) continue;
      if (info.firstTradeSol < FIRST_TRADE_MIN || info.firstTradeSol >= FIRST_TRADE_MAX) continue;
      if (state.slot - info.createdSlot > ENTRY_WINDOW_SLOTS) continue;
      if (state.positions.has(mint) || buyPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue; // not feasible yet; try a later batch
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
      info.decided = true;
    }
    return orders;
  },
});
