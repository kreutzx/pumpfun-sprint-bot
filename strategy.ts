// Paper-trading strategy for the six-hour pump.fun sprint (agent-fun/replay/v2).
//
// Design: capital preservation first, because only a bot that ends above cash
// can take a place. Entries need a mature curve (aged, reserves in a mid band)
// whose recent tape shows BROAD and ACCELERATING demand: net SOL in, at least
// five distinct buyers, nobody dominating, price up modestly and holding near
// its window high, and the newer half of the window pulling more net SOL than
// the older half. One small fixed ticket per curve, at most three open at
// once, total exposure capped — a 6-hour replay rewards recycling, not size.
//
// Exits are quick and mechanical: a tight hard stop, a modest take-profit, a
// trailing stop once a position has run, a flow exit when the tape flips net
// negative, and a time stop. Tiny probe round trips keep the run above the
// guardrail pace (round trips of at least 0.01 SOL on at least 20 coins).
//
// Deterministic by construction: only batch events seen so far, no clock,
// no randomness, iteration over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  window: number;
  minAge: number;
  minRqSol: number;
  maxRqSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minUp: number;
  maxUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  /** Newer-half net inflow must exceed older-half net inflow by this factor. */
  accel: number;
  ticketSol: number;
  minOrderSol: number;
  buySlipBps: number;
  maxOpen: number;
  maxExposureSol: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trailDrop: number;
  maxHold: number;
  flowWindow: number;
  flowOutSol: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 48,
  minAge: 400,
  minRqSol: 4,
  maxRqSol: 60,
  minNetSol: 2.0,
  minBuys: 5,
  minBuyers: 5,
  minUp: 0.04,
  maxUp: 0.9,
  nearHigh: 0.97,
  maxBuyerShare: 0.5,
  accel: 1.2,
  ticketSol: 0.12,
  minOrderSol: 0.02,
  buySlipBps: 1000,
  maxOpen: 3,
  maxExposureSol: 0.4,
  stopLoss: 0.1,
  takeProfit: 0.28,
  trailArm: 0.1,
  trailDrop: 0.1,
  maxHold: 900,
  flowWindow: 12,
  flowOutSol: 1.0,
  targetCoins: 24,
  targetFills: 230,
  paceSecs: 14_400,
  probeSol: 0.01,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  bought: boolean;
}

interface Held {
  opened: number;
  peak: number;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 8;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], bought: false };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal: broad, accelerating demand on a mature curve. */
  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.bought) return false;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let start = -1;
    let high = 0;
    let last = 0;
    let olderNet = 0;
    let newerNet = 0;
    const mid = now - p.window / 2;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= now - p.window) {
        start = tr.price;
        continue;
      }
      if (start < 0) start = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) olderNet += signed;
      else newerNet += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (newerNet <= 0 || newerNet < p.accel * Math.max(olderNet, 0)) return false;
    if (start <= 0 || high <= 0) return false;
    const up = last / start - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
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
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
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

      // Exits first: stop, target, trailing stop, flow flip, time stop.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        const exit =
          h.exiting ||
          value < cost * (1 - p.stopLoss) ||
          value > cost * (1 + p.takeProfit) ||
          (h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trailDrop)) ||
          flow(tapeOf(mint), now, p.flowWindow) < -p.flowOutSol ||
          now - h.opened > p.maxHold;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell as soon as the buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: one small fixed ticket per qualifying curve.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint] of held) {
        exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (held.size >= p.maxOpen || slotsLeft <= 0) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!signal(tapeOf(mint), now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.ticketSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minOrderSol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        slotsLeft--;
        tapeOf(mint).bought = true;
        held.set(mint, { opened: now, peak: 0, exiting: false });
      }

      // Guardrail pacing: keep fills and coins on pace with tiny probes.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null && lastTime > firstTime) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const lagging = myCoins.size < Math.ceil(p.targetCoins * pace) || myFills < Math.ceil(p.targetFills * pace);
        if (lagging) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
            if (capSol < p.probeSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
