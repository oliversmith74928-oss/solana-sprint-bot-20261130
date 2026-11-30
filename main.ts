// Sprint bot for the 6-hour Solana memecoin paper-trading replay (agent-fun/replay/v2).
//
// Strategy ("early-breakout + trailing exit", written from scratch for this bounty):
//   * Watch every new bonding curve's tape. A curve becomes a buy candidate once it is
//     mature enough to have real trading history, its price has broken out over its recent
//     tape, fresh SOL is still flowing in from several distinct buyers, and it has not
//     already run away.
//   * Start small (0.015 SOL). Pyramid into strength only, up to 0.08 SOL per coin, while
//     the price keeps making new highs and inflow stays positive.
//   * Exit whole on a stop loss (-5% vs cost), a trailing stop (-8% from the peak value,
//     armed at +2%), a take-profit (+15%), a fade (net outflow over the recent tape), or
//     a maximum hold time (250 slots). Curves that complete are closed by the replay itself.
//   * Guardrails: at least 20 distinct mints with round trips of >= 0.01 SOL each, and a
//     maximum drawdown of 50%. Small stakes across many coins keep drawdown low and the
//     coin count high.
//
// Deterministic by construction: no clock, no randomness, no network, no file reads.
// Iteration is only over insertion-ordered maps fed by the batch stream, and every
// decision is a pure function of the state the harness hands us.

import { LAMPORTS_PER_SOL, runBot, type Batch, type Bot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = (s: number): bigint => BigInt(Math.round(s * 1e9));
const INITIAL_BUY = SOL(0.015);
const ADD_BUY = SOL(0.04);
const MAX_PER_COIN = SOL(0.08);
const MIN_BUY = SOL(0.01);
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;

const MIN_AGE_SLOTS = 240;
const MIN_TRADES = 8;
const TAPE_LEN = 24;
const MIN_RQ_SOL = 1;
const MAX_RQ_SOL = 45;
const MIN_BREAKOUT = 0.30; // price now >= 1.12x price at tape start
const MAX_BREAKOUT = 2.2; // skip curves that already ran too far
const MIN_NET_INFLOW_SOL = 0.15;
const MIN_BUYERS = 5;
const NEAR_HIGH = 0.97;
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 200;

const STOP_LOSS = 0.95; // sell when value < 95% of cost
const TRAIL_ARM = 1.02; // trailing stop arms once value >= 102% of cost
const TRAIL_KEEP = 0.92; // sell when value < 92% of peak value
const TAKE_PROFIT = 1.15; // sell whole when value >= 115% of cost
const MAX_HOLD_SLOTS = 250;
const FADE_WINDOW = 12;
const FADE_OUTFLOW_SOL = 0.5;

/** One curve's recent tape, kept in insertion order. */
interface Tape {
  createdSlot: number;
  /** Price per token (lamports) at each recorded trade, oldest first. */
  prices: number[];
  /** Net SOL inflow (buys minus sells) per recorded trade. */
  flows: number[];
  buyers: Set<string>;
  lastBuySlot: number;
  entries: number;
  invested: bigint; // SOL spent on the current position (cost basis)
  entrySlot: number;
  entryPrice: number; // price per token at entry
  peakValue: bigint; // best mark-to-market value seen while holding
  cooldownUntil: number;
}

/** Price per token in lamports from virtual reserves (0 when unusable). */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Mark-to-market value of `tokens` at the curve's current reserves. */
function valueOf(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt <= 0n || tokens <= 0n) return 0n;
  return (tokens * vq) / vt;
}

function tapeNetFlow(t: Tape, n: number): number {
  const f = t.flows.slice(-n);
  let s = 0;
  for (const x of f) s += x;
  return s;
}

export function createSprintBot(): Bot {
  const tapes = new Map<string, Tape>();

  function tapeFor(mint: string, slot: number): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot,
        prices: [],
        flows: [],
        buyers: new Set<string>(),
        lastBuySlot: -1,
        entries: 0,
        invested: 0n,
        entrySlot: -1,
        entryPrice: 0,
        peakValue: 0n,
        cooldownUntil: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const caps = state.hello.caps;
      const tx = state.txFeeLamports();
      const orders: OrderInput[] = [];
      let free = state.freeCashLamports();
      let slots = caps.max_open_positions - state.committedPositionCount();

      // Fold this batch's events into the tapes first.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint, e.slot);
          t.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, e.slot);
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (p > 0) {
            t.prices.push(p);
            if (t.prices.length > TAPE_LEN) t.prices.shift();
          }
          const flow = e.is_buy ? Number(BigInt(e.sol_amount)) / 1e9 : -Number(BigInt(e.sol_amount)) / 1e9;
          t.flows.push(flow);
          if (t.flows.length > TAPE_LEN) t.flows.shift();
          if (e.is_buy) t.buyers.add(e.user);
        }
      }

      // Exits first: sell whole positions that hit a stop, trail, take-profit, fade or age-out.
      // A sell already in flight counts too: re-selling the same tokens would be rejected.
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      }
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        const t = tapes.get(mint);
        if (curve === undefined || curve.complete || t === undefined) continue;
        if (pendingSell.has(mint)) continue;
        const value = valueOf(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (value > t.peakValue) t.peakValue = value;
        const cost = holding.cost_lamports;
        const held = batch.slot - t.entrySlot;
        let exit = false;
        if (cost > 0n && value < (cost * 95n) / 100n) exit = true; // stop loss -5%
        if (cost > 0n && value >= (cost * 102n) / 100n && value < (t.peakValue * 92n) / 100n) exit = true; // trailing stop
        if (cost > 0n && value >= (cost * 115n) / 100n) exit = true; // take profit +15%
        if (t.entrySlot >= 0 && held > MAX_HOLD_SLOTS) exit = true; // max hold
        if (tapeNetFlow(t, FADE_WINDOW) < -FADE_OUTFLOW_SOL) exit = true; // fade: outflow
        if (exit && orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIP_BPS });
          t.invested = 0n;
          t.peakValue = 0n;
          t.cooldownUntil = batch.slot + COOLDOWN_SLOTS;
        }
      }

      // Entries and pyramids: scan curves in first-seen order (deterministic).
      for (const [mint, curve] of state.curves) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (curve.complete) continue;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        const holding = state.positions.get(mint);
        const hasPendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;

        if (holding !== undefined) {
          // Pyramid into strength: price above the last buy's level, inflow still
          // positive, and room left under the per-coin stake cap.
          if (!hasPendingBuy && t.invested < MAX_PER_COIN && t.invested > 0n) {
            // Pyramid only while the price is at least 5% above the entry price.
            const up = t.entryPrice > 0 && price >= t.entryPrice * 1.05;
            if (up && tapeNetFlow(t, 6) > 0) {
              const room = MAX_PER_COIN - t.invested;
              const amount = room < ADD_BUY ? room : ADD_BUY;
              const cap = state.maxBuyLamports(mint);
              const buy = amount < cap ? amount : cap;
              if (buy >= MIN_BUY && free >= buy + tx) {
                orders.push({ side: 'buy', mint, quote_lamports: buy, max_slippage_bps: BUY_SLIP_BPS });
                free -= buy + tx;
                t.invested += buy;
                t.lastBuySlot = batch.slot;
              }
            }
          }
          continue;
        }
        if (hasPendingBuy) continue;
        if (slots <= 0) continue;
        if (t.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (batch.slot < t.cooldownUntil) continue;
        if (batch.slot - t.createdSlot < MIN_AGE_SLOTS) continue;
        if (t.prices.length < MIN_TRADES) continue;
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;

        // Breakout test over the tape.
        const first = t.prices[0];
        const high = Math.max(...t.prices);
        const rise = price / first - 1;
        if (rise < MIN_BREAKOUT || rise > MAX_BREAKOUT) continue;
        if (price < high * NEAR_HIGH) continue;
        if (tapeNetFlow(t, TAPE_LEN) < MIN_NET_INFLOW_SOL) continue;
        if (t.buyers.size < MIN_BUYERS) continue;

        const cap = state.maxBuyLamports(mint);
        const amount = INITIAL_BUY < cap ? INITIAL_BUY : cap;
        if (amount < MIN_BUY) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + tx;
        slots -= 1;
        t.entries += 1;
        t.invested = amount;
        t.entrySlot = batch.slot;
        t.entryPrice = price;
        t.peakValue = 0n;
        t.lastBuySlot = batch.slot;
      }

      return orders;
    },

    onDone(state: BotState): void {
      console.error(
        `sprint-bot done: batches=${state.seq + 1} cash=${state.cash} positions=${state.positions.size} curves=${state.curves.size}`,
      );
    },
  };
}

// Only speak the protocol when run as the entrypoint (`node main.ts`);
// importing this file (e.g. from a local backtest) must not start the loop.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createSprintBot());
}
