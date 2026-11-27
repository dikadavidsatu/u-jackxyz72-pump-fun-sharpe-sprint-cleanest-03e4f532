// tools/sim.ts — a small, deterministic, in-process simulator for the
// strategy: it invents a miniature pump.fun universe (a few archetype
// coins: steady grinders, a rug, a vertical spike, dead launches), feeds
// hello/batch lines through the real vendor BotState and the real
// strategy object, executes the returned orders against constant-product
// curves one batch later (the harness's latency), and prints a summary
// with the hourly Sharpe of the marked-to-market equity curve.
//
//   node tools/sim.ts
//
// It is a smoke test, not a forecast: it exists to prove the bot speaks
// the protocol, sizes orders inside the caps, exits by rule and keeps
// its books straight, on data nobody tuned it against. All randomness
// comes from one fixed-seed LCG, so every run prints the same numbers.

import {
  BotState,
  LAMPORTS_PER_SOL,
  type Account,
  type Batch,
  type ChainEvent,
  type Fill,
  type Hello,
  type Mark,
  type Order,
} from '../vendor/makefun-bot.ts';
import { createStrategy } from '../strategy.ts';

const SOL = LAMPORTS_PER_SOL;
const CURVE_FEE_BPS = 100n; // 1% taken from the quote side of every trade
const TX_FEE = 6000n; // base + priority, lamports per order

// ------------------------------------------------------------ randomness

/** A fixed-seed LCG: the same stream on every run, on every machine. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function fakePubkey(rand: () => number, tag: number): string {
  let out = '';
  for (let i = 0; i < 40; i++) out += BASE58[Math.floor(rand() * 58)];
  // Make the tag visible in the string so logs stay readable and unique.
  return out.slice(0, 36) + BASE58[tag % 58] + out.slice(37);
}

// ------------------------------------------------------------ the world

interface SimCurve {
  mint: string;
  creator: string;
  kind: 'grinder' | 'rug' | 'spike' | 'dead';
  vt: bigint; // virtual token reserves
  vq: bigint; // virtual quote (SOL) reserves
  rt: bigint; // real token reserves
  rq: bigint; // real quote reserves
  bornTick: number;
  dead: boolean;
}

const START_VT = 1_073_000_000_000_000n; // ~1.073B tokens at 6 decimals
const START_VQ = 30n * SOL; // the usual 30 SOL of virtual quote

function buyQuote(curve: SimCurve, grossQuote: bigint): bigint {
  // Tokens out for a gross quote in, the fee skimmed off the quote first.
  const eff = grossQuote - (grossQuote * CURVE_FEE_BPS) / 10_000n;
  const out = curve.vt - (curve.vt * curve.vq) / (curve.vq + eff);
  curve.vq += eff;
  curve.vt -= out;
  curve.rq += grossQuote;
  curve.rt -= out;
  return out;
}

function sellTokens(curve: SimCurve, tokens: bigint): bigint {
  // Gross quote out for tokens in, before the fee. The constant-product
  // gross is always below the reserve in exact math; integer rounding can
  // make it equal, so keep a lamport of residue and the price stays sane.
  let gross = curve.vq - (curve.vq * curve.vt) / (curve.vt + tokens);
  if (gross >= curve.vq && curve.vq > 1n) gross = curve.vq - 1n;
  curve.vt += tokens;
  curve.vq -= gross;
  curve.rt += tokens;
  const net = gross - (gross * CURVE_FEE_BPS) / 10_000n;
  curve.rq -= net > curve.rq ? curve.rq : net;
  return net;
}

function grossValue(curve: SimCurve, tokens: bigint): bigint {
  if (tokens <= 0n) return 0n;
  return curve.vq - (curve.vq * curve.vt) / (curve.vt + tokens);
}

// ------------------------------------------------------------ main

function main(): void {
  const rand = lcg(20261127);
  const capital = 20n * SOL;

  const hello: Hello = {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 1, residue: 0 },
    },
    capital: { lamports: capital.toString() },
    caps: { max_open_positions: 10, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 25, shorts: false, leverage: false },
    latency_slots: 38,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 5,
      base_fee_lamports: '5000',
      priority_fee_lamports: '1000',
      failed_tx_bps: 0,
    },
  };

  // The cast: 6 grinders, 2 rugs, 1 spike, 3 dead launches.
  const kinds: SimCurve['kind'][] = [
    'grinder', 'grinder', 'rug', 'grinder', 'dead', 'grinder',
    'spike', 'grinder', 'rug', 'dead', 'grinder', 'dead',
  ];
  const curves: SimCurve[] = kinds.map((kind, i) => ({
    mint: fakePubkey(rand, i + 1),
    creator: fakePubkey(rand, 40 + i),
    kind,
    vt: START_VT,
    vq: START_VQ,
    rt: START_VT,
    rq: 0n,
    bornTick: i * 110, // births spread over the whole window, as in the real tape
    dead: false,
  }));
  const crowd: string[] = [];
  for (let i = 0; i < 24; i++) crowd.push(fakePubkey(rand, 80 + i));

  const bot = createStrategy();
  const state = new BotState(hello);
  bot.onHello?.(state);

  let cash = capital;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  let pendingFills: Fill[] = [];
  let pendingAccount: Account | null = null;

  const TICKS = 1440; // 1440 batches x 15 s = 6 simulated hours, the real window
  const TICK_SEC = 15n;
  const TICK_SLOTS = 38;
  const T0 = 1_795_500_000n; // arbitrary fixed epoch

  let ordersSent = 0;
  let fillsFilled = 0;
  let roundTrips = 0;
  let realized = 0n;
  const equityByTick: bigint[] = [];

  const snapshotAccount = (): Account => ({
    cash_lamports: cash.toString(),
    positions: [...positions.entries()]
      .filter(([, p]) => p.tokens > 0n)
      .map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
  });

  for (let tick = 0; tick < TICKS; tick++) {
    const slot = 1_000_000 + tick * TICK_SLOTS;
    const ts = T0 + BigInt(tick) * TICK_SEC;
    const events: ChainEvent[] = [];
    let chainSeq = 0;

    // --- the crowd trades; curves are born, live and (for rugs) die
    for (const c of curves) {
      if (tick === c.bornTick) {
        events.push({
          event: 'CreateEvent', mint: c.mint, creator: c.creator, user: c.creator,
          slot, signature: `sim${tick}-${chainSeq}`, block_time: Number(ts), chain_seq: chainSeq++,
          timestamp: ts.toString(), virtual_token_reserves: c.vt.toString(),
          virtual_quote_reserves: c.vq.toString(), real_token_reserves: c.rt.toString(),
        } as unknown as ChainEvent);
        continue;
      }
      if (tick < c.bornTick || c.dead) continue;
      const age = tick - c.bornTick;
      const trades = c.kind === 'dead' ? (rand() < 0.25 ? 1 : 0) : 1 + Math.floor(rand() * 3);
      for (let k = 0; k < trades; k++) {
        // Decide the crowd's direction from the archetype.
        let buyProb = 0.62;
        if (c.kind === 'grinder') buyProb = 0.66;
        if (c.kind === 'spike') buyProb = age < 40 ? 0.9 : 0.25;
        if (c.kind === 'rug') buyProb = age < 30 ? 0.7 : 0.12;
        if (c.kind === 'dead') buyProb = 0.5;
        const isBuy = rand() < buyProb;
        const user = c.kind === 'rug' && age >= 30 && !isBuy && rand() < 0.3
          ? c.creator
          : crowd[Math.floor(rand() * crowd.length)];
        const size = BigInt(Math.floor((0.15 + rand() * 1.1) * 1e9));
        let tokenAmount = 0n;
        let quote = size;
        if (isBuy) {
          tokenAmount = buyQuote(c, size);
        } else {
          // A crowd sell of roughly `size` quote worth of tokens. A curve
          // whose virtual quote is nearly drained takes no more sells
          // (integer rounding would otherwise pin its price at zero).
          if (c.vq < SOL / 2n) continue;
          const price = Number(c.vq) / Number(c.vt);
          let toks = BigInt(Math.floor((Number(size) / price) * (0.8 + rand() * 0.4)));
          const maxToks = c.vt / 5n; // one trade never moves more than a fifth of the curve
          if (toks > maxToks) toks = maxToks;
          if (toks <= 0n) continue;
          quote = sellTokens(c, toks);
          tokenAmount = toks;
        }
        events.push({
          event: 'TradeEvent', mint: c.mint, creator: c.creator, user,
          slot, signature: `sim${tick}-${chainSeq}`, block_time: Number(ts), chain_seq: chainSeq++,
          timestamp: ts.toString(), is_buy: isBuy, sol_amount: quote.toString(),
          token_amount: tokenAmount.toString(),
          virtual_quote_reserves: c.vq.toString(), virtual_token_reserves: c.vt.toString(),
          real_quote_reserves: c.rq.toString(), real_token_reserves: c.rt.toString(),
        } as unknown as ChainEvent);
        if (c.kind === 'rug' && age === 90) c.dead = true; // tape stops; no CompleteEvent in sim
      }
    }

    // --- deliver last tick's fills with this batch
    const fills = pendingFills;
    pendingFills = [];
    const account = pendingAccount ?? snapshotAccount();
    pendingAccount = null;
    const marks: Mark[] = [];
    for (const c of curves) {
      if (positions.has(c.mint) || state.pending.size > 0) {
        marks.push({
          mint: c.mint, slot,
          virtual_token_reserves: c.vt.toString(), virtual_quote_reserves: c.vq.toString(),
          real_token_reserves: c.rt.toString(), real_quote_reserves: c.rq.toString(),
        });
      }
    }

    const batch: Batch = { type: 'batch', seq: tick, slot, events, marks, fills, account };
    state.applyBatch(batch);
    const orders: Order[] = state.toOrders(bot.onBatch(state, batch));
    state.recordOrders(orders);
    ordersSent += orders.length;

    // --- execute the orders against the curves; fills land next tick
    for (const o of orders) {
      const c = curves.find((x) => x.mint === o.mint);
      if (c === undefined) continue;
      cash -= TX_FEE;
      if (o.side === 'buy') {
        const spend = BigInt(o.quote_lamports);
        if (spend > cash) {
          pendingFills.push(fill(o, 'rejected', 'insufficient_cash', slot, 0n, 0n));
          cash += 0n; // the fee stays paid, the spend never left
          continue;
        }
        cash -= spend;
        const toks = buyQuote(c, spend);
        const p = positions.get(o.mint) ?? { tokens: 0n, cost: 0n };
        p.tokens += toks;
        p.cost += spend;
        positions.set(o.mint, p);
        pendingFills.push(fill(o, 'filled', null, slot, spend, toks));
        fillsFilled += 1;
      } else {
        const want = BigInt(o.token_amount);
        const p = positions.get(o.mint);
        if (p === undefined || p.tokens < want) {
          pendingFills.push(fill(o, 'rejected', 'insufficient_tokens', slot, 0n, 0n));
          continue;
        }
        const got = sellTokens(c, want);
        cash += got;
        const costShare = (p.cost * want) / p.tokens;
        realized += got - costShare;
        p.tokens -= want;
        p.cost -= costShare;
        if (p.tokens === 0n) {
          positions.delete(o.mint);
          roundTrips += 1;
        }
        pendingFills.push(fill(o, 'filled', null, slot, got, want));
        fillsFilled += 1;
      }
    }
    pendingAccount = snapshotAccount();

    // --- mark-to-market equity for this tick
    let equity = cash;
    for (const [mint, p] of positions) {
      const c = curves.find((x) => x.mint === mint);
      if (c !== undefined) equity += grossValue(c, p.tokens);
    }
    equityByTick.push(equity);
  }

  // ------------------------------------------------------------ report
  const finalEquity = equityByTick[equityByTick.length - 1];
  const ticksPerHour = Number(3600n / TICK_SEC);
  const hourEnds: bigint[] = [capital];
  for (let idx = ticksPerHour - 1; idx < equityByTick.length; idx += ticksPerHour) {
    hourEnds.push(equityByTick[idx]);
  }
  const hourlyReturns: number[] = [];
  for (let i = 1; i < hourEnds.length; i++) {
    const prev = hourEnds[i - 1];
    if (prev > 0n) hourlyReturns.push(Number(hourEnds[i] - prev) / Number(prev));
  }
  const mean = hourlyReturns.reduce((a, b) => a + b, 0) / Math.max(1, hourlyReturns.length);
  const variance = hourlyReturns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, hourlyReturns.length);
  const sharpe = variance > 0 ? mean / Math.sqrt(variance) : 0;
  let peak = equityByTick[0];
  let maxDd = 0;
  for (const e of equityByTick) {
    if (e > peak) peak = e;
    const dd = Number(peak - e) / Number(peak);
    if (dd > maxDd) maxDd = dd;
  }

  const solFmt = (v: bigint) => `${(Number(v) / 1e9).toFixed(4)} SOL`;
  console.error('--- sim summary (synthetic data; a smoke test, not a forecast) ---');
  console.error(`ticks ${TICKS} (6 simulated hours), orders sent ${ordersSent}, fills ${fillsFilled}`);
  console.error(`round trips closed ${roundTrips}, realized PnL ${solFmt(realized)}`);
  console.error(`final equity ${solFmt(finalEquity)} on ${solFmt(capital)} capital (${((Number(finalEquity - capital) / Number(capital)) * 100).toFixed(2)}%)`);
  console.error(`hourly returns ${hourlyReturns.map((r) => `${(r * 100).toFixed(2)}%`).join(', ') || 'n/a'}`);
  console.error(`hourly Sharpe ${sharpe.toFixed(3)}, max drawdown ${(maxDd * 100).toFixed(2)}%`);
}

function fill(o: Order, status: Fill['status'], reason: Fill['reason'], slot: number, quote: bigint, tokens: bigint): Fill {
  return {
    client_id: o.client_id,
    mint: o.mint,
    side: o.side,
    status,
    reason,
    decided_slot: slot,
    slot: slot + 38,
    quote_lamports: quote.toString(),
    token_amount: tokens.toString(),
    fee_lamports: '0',
    tx_fee_lamports: TX_FEE.toString(),
    fee_fallback: false,
  };
}

main();
