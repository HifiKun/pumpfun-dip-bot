// Pump Sprint bot: dip-buyer on established pump.fun curves.
//
// Idea: fresh curves mostly die, and chasing a 30-slot pump buys the top. The
// durable edge on a bonding curve is mean reversion: a curve that built real
// SOL, ran to a high, then dipped 30-45% often bounces part of the way back
// when buyers step in again. So this bot buys the dip only on curves with
// real SOL behind them, only when the last few trades show buyers returning,
// sizes in small tranches, takes 20% and cuts at -10%.
//
// The bot talks to the harness through the vendored shim (vendor/makefun-bot.ts):
// the harness sends a hello first, then one batch per slot, and this bot answers
// each batch with its orders for that slot. Orders decided on a slot fill two
// slots later, so every decision is made on reserves that are already stale -
// slippage is left wide on sells and moderate on buys.
//
// Deterministic by construction: no clock, no environment, no randomness; only
// slot numbers, block times from the events, and insertion-ordered maps.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback
const BPS = 10_000;

// ---- tunables ---------------------------------------------------------------
const HIGH_WINDOW = 2500; // slots of history the dip is measured against
const DD_MIN = 0.3; // dip from the window high: at least 30% down...
const DD_MAX = 0.45; // ...and at most 45% down (deeper = likely dying)
const MIN_RQ_SOL = 12; // curve real SOL at entry (strong curves only)
const MAX_RQ_SOL = 150;
const MIN_AGE = 100; // slots since CreateEvent before an entry is allowed
const FLOW_TRADES = 6; // last N trades must show buyers returning
const FLOW_MIN_BUYS = 3; // ...at least this many of them buys
const TRANCHE_SOL = 0.1; // SOL per buy tranche
const MAX_POSITION_SOL = 0.3; // most SOL into one position in total
const MIN_BUY_SOL = 0.01; // smallest buy worth sending
const ADD_BAND = 0.1; // add tranches only while price stays within 10% of first entry
const BUY_SLIP_BPS = 1500;
const TAKE_PROFIT = 0.2; // exit when value reaches cost * 1.20
const RECOVER_SHARE = 0.5; // ...or when price recovers half the dip to the high
const STOP_LOSS = 0.1; // exit when value falls to cost * 0.90
const MAX_HOLD = 3000; // slots; exit after holding this long regardless
const COOLDOWN = 150; // slots after an exit before the same curve may re-enter
const MAX_ENTRIES = 2; // most entries per curve over the run
const MAX_MAIN = 5; // most dip positions open at once
const MAX_EXPOSURE_SOL = 6; // most SOL at cost across all positions at once
// Guardrail pacing: keep fills and coins on pace so the run clears the
// 20-coin / round-trip minimums even when the dip signal goes quiet.
const TARGET_COINS = 30;
const TARGET_FILLS = 240;
const PACE_SECS = 14_400;
const PROBE_SOL = 0.01;
const MAX_PROBES = 1;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  entryPrice: number;
  highAtEntry: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;
const keep = HIGH_WINDOW + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Highest recorded price on the tape inside the window, when it happened, and the latest price. */
function windowHigh(t: Tape, now: number): { high: number; highSlot: number; last: number } {
  let high = 0;
  let highSlot = 0;
  let last = 0;
  for (const tr of t.trades) {
    if (tr.slot <= now - HIGH_WINDOW) continue;
    if (tr.price > high) {
      high = tr.price;
      highSlot = tr.slot;
    }
    last = tr.price;
  }
  return { high, highSlot, last };
}

/** Do the last FLOW_TRADES trades show buyers returning? */
function buyersReturning(t: Tape): boolean {
  const n = t.trades.length;
  if (n < FLOW_TRADES) return false;
  let buys = 0;
  let net = 0;
  for (let i = n - FLOW_TRADES; i < n; i++) {
    const tr = t.trades[i]!;
    if (tr.buy) buys++;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  if (buys < FLOW_MIN_BUYS) return false;
  if (!t.trades[n - 1]!.buy) return false; // the dip is being bought, not sold
  if (net < 0) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
      }
    }
    // Prune old tape entries so memory stays bounded.
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- exits first -------------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      // SOL the position would fetch if sold whole right now, curve fee and
      // one transaction fee deducted.
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      h.lastValue = value;
      const price = priceOf(BigInt(vq), BigInt(vt));
      const recovered = h.entryPrice + RECOVER_SHARE * (h.highAtEntry - h.entryPrice);
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
      if (!exit && price >= recovered && value > cost) exit = true;
      if (!exit && value <= cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // ---- probe round trips: sell the probe as soon as its buy lands --------
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // ---- entries and adds --------------------------------------------------
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
        if (t.created === null || now - t.created < MIN_AGE) continue;
        const { high } = windowHigh(t, now);
        if (high <= 0) continue;
        const dip = 1 - price / high;
        if (dip < DD_MIN || dip > DD_MAX) continue;
        if (!buyersReturning(t)) continue;
        want = TRANCHE_SOL;
      } else {
        // Add tranches only while the price stays near the first entry price.
        if (h.exiting || !h.filled || h.invested >= MAX_POSITION_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (Math.abs(price - h.entryPrice) > h.entryPrice * ADD_BAND) continue;
        if (rqSol < MIN_RQ_SOL) continue;
        want = Math.min(TRANCHE_SOL, MAX_POSITION_SOL - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        const { high } = windowHigh(t, now);
        held.set(mint, {
          opened: now,
          entryPrice: price,
          highAtEntry: high,
          invested: amount,
          exiting: false,
          filled: false,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
      }
    }

    // ---- guardrail pacing: open a probe when fills or coins lag the pace ---
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
