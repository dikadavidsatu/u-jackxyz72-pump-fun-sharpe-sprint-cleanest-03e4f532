// Local research simulator: my own re-implementation of the replay's market model
// as the kit's RULES.txt and competition.yaml describe it — constant-product fills
// two slots after the decision, persistent self-impact, curve fees from the landing
// trade, per-order tx fees, the seeded 2% failure draw, closes on complete and at
// the end. It exists only to iterate on strategy.ts quickly and to print hourly
// Sharpe (the ranking metric), per-hour returns, per-coin detail and drawdown;
// the score that counts is always the kit's grade-local.
//
//   node tools/backtest.ts <kit dir> ['{"tp1Gain":0.12}'] [--trips]
//
// Not part of the bot: the grader runs main.ts only. Deterministic: no clock, no
// Math.random, no network. The failure seed is derived from the dataset hash, so
// anyone with the kit rebuilds the same run.

import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BotState, LAMPORTS_PER_SOL, type Batch, type Fill, type Hello, type Mark, type Order } from '../vendor/makefun-bot.ts';

export const BPS = 10_000n;
const MASK = (1n << 64n) - 1n;

/** splitmix64-style mixer; the seeded draws below key off it. */
function mix64(z0: bigint): bigint {
  let z = z0 & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}
function keyed(seed: bigint, ...parts: bigint[]): bigint {
  let h = mix64((seed + 0x9e3779b97f4a7c15n) & MASK);
  for (const p of parts) h = mix64((h ^ (p & MASK)) + 0x9e3779b97f4a7c15n);
  return h;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);

export interface Dataset {
  events: any[];
  sha256: string;
  firstSlot: number;
  lastSlot: number;
}

export function loadDataset(kit: string): Dataset {
  const manifest = JSON.parse(readFileSync(`${kit}/dataset/manifest.json`, 'utf8'));
  const events: any[] = [];
  for (const f of manifest.files) {
    const raw = gunzipSync(readFileSync(`${kit}/dataset/${f.path}`)).toString('utf8');
    for (const line of raw.split('\n')) {
      if (line.length > 0) events.push(JSON.parse(line));
    }
  }
  events.sort((a, b) => a.slot - b.slot || a.chain_seq - b.chain_seq);
  return { events, sha256: manifest.dataset_sha256, firstSlot: events[0].slot, lastSlot: events[events.length - 1].slot };
}

/** Deterministic u64 seed from the competition slug, phase and dataset hash. */
export function phaseSeed(slug: string, phase: string, datasetSha: string): bigint {
  const h = createHash('sha256').update(`${slug}|${phase}|${datasetSha}`).digest();
  return h.readBigUInt64BE(0);
}

export function makeHello(seed: bigint): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: seed.toString(),
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

// ---------------------------------------------------------------------------
// Curve state and the constant-product fill model
// ---------------------------------------------------------------------------

interface CurveState {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  complete: boolean;
}

interface Pending {
  order: Order;
  seq: number;
  index: number;
  decidedSlot: number;
  fillSlot: number;
  /** Reserves at decision time (slippage reference). */
  dvq: bigint;
  dvt: bigint;
  drq: bigint;
}

/** Buy `spend` lamports (fees included) against reserves s: tokens out, fees, paid. */
function quoteBuy(spend: bigint, s: CurveState, p: bigint, c: bigint) {
  const net = (spend * BPS) / (BPS + p + c);
  const fee = feeOf(net, p);
  const cf = feeOf(net, c);
  const over = net + fee + cf > spend ? net + fee + cf - spend : 0n;
  const q = net - over;
  if (q <= 1n) return { q: 0n, t: 0n, fee: 0n, cf: 0n, paid: 0n };
  let t = ((q - 1n) * s.vt) / (s.vq + q - 1n);
  if (t > s.rt) {
    t = s.rt;
    if (t === 0n) return { q: 0n, t: 0n, fee: 0n, cf: 0n, paid: 0n };
    const qq = (t * s.vq) / (s.vt - t) + 1n;
    return { q: qq, t, fee: feeOf(qq, p), cf: feeOf(qq, c), paid: qq + feeOf(qq, p) + feeOf(qq, c) };
  }
  return { q, t, fee, cf, paid: q + fee + cf };
}

/** Sell `t` tokens against reserves s: quote out before fees, fees, proceeds. */
function quoteSell(t: bigint, s: CurveState, p: bigint, c: bigint) {
  const q = (t * s.vq) / (s.vt + t);
  const fee = feeOf(q, p);
  const cf = feeOf(q, c);
  return { q, fee, cf, proceeds: q - fee - cf };
}

export interface SimResult {
  net: bigint;
  hourlyReturns: number[];
  sharpe: number | null;
  fills: number;
  mints: number;
  failed: number;
  rejected: Record<string, number>;
  maxDD: number;
  minEquity: number;
  perMint: Map<string, bigint>;
  /** Canonical action log (one JSON line per batch reply) for the determinism check. */
  actionLog: string[];
  log: string[];
}

// ---------------------------------------------------------------------------
// The replay runner
// ---------------------------------------------------------------------------

export function simulate(ds: Dataset, hello: Hello, onBatch: (state: BotState, batch: Batch) => unknown): SimResult {
  const seed = BigInt(hello.seed);
  const state = new BotState(hello);
  const curves = new Map<string, CurveState>();
  const pending: Pending[] = [];
  const perMint = new Map<string, bigint>();
  const rejected: Record<string, number> = {};
  const actionLog: string[] = [];
  const log: string[] = [];
  const txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
  const pBps = BigInt(hello.fees.protocol_bps_fallback);
  const cBps = BigInt(hello.fees.creator_bps_fallback);
  const maxPos = hello.caps.max_open_positions;
  const maxBps = BigInt(hello.caps.max_order_bps_of_real_reserve);

  let cash = BigInt(hello.capital.lamports);
  const holdings = new Map<string, { tokens: bigint; cost: bigint }>();
  let fills = 0;
  let failed = 0;
  let peak = Number(hello.capital.lamports) / 1e9;
  let maxDD = 0;
  let minEquity = peak;
  let firstBlockTime: number | null = null;
  const hourlyEquity: number[] = [];
  let nextHourMark = -1;
  let seq = 0;

  const curveOf = (mint: string): CurveState => {
    let c = curves.get(mint);
    if (c === undefined) {
      c = { vq: 0n, vt: 0n, rq: 0n, rt: 0n, complete: false };
      curves.set(mint, c);
    }
    return c;
  };

  /** Current portfolio value in SOL (cash + positions marked at sell value). */
  const equitySol = (): number => {
    let v = Number(cash) / 1e9;
    for (const [mint, h] of holdings) {
      const c = curves.get(mint);
      if (c === undefined || h.tokens <= 0n) continue;
      const q = quoteSell(h.tokens, c, pBps, cBps);
      v += Number(q.proceeds) / 1e9;
    }
    return v;
  };

  const noteEquity = (blockTime: number | null): void => {
    if (blockTime === null) return;
    if (firstBlockTime === null) {
      firstBlockTime = blockTime;
      nextHourMark = firstBlockTime + 3600;
      hourlyEquity.push(equitySol());
    }
    while (blockTime >= nextHourMark) {
      hourlyEquity.push(equitySol());
      nextHourMark += 3600;
    }
    const e = equitySol();
    if (e > peak) peak = e;
    if (e < minEquity) minEquity = e;
    if (peak > 0) maxDD = Math.max(maxDD, (peak - e) / peak);
  };

  const flatten = (mint: string, kind: string, slot: number, fillsOut: Fill[]): void => {
    const h = holdings.get(mint);
    if (h === undefined || h.tokens <= 0n) return;
    const c = curveOf(mint);
    const q = quoteSell(h.tokens, c, pBps, cBps);
    const tokens = h.tokens;
    if (q.proceeds > txFee) {
      cash += q.proceeds - txFee;
      c.vq += q.q;
      c.vt -= tokens;
      c.rq += q.q;
      c.rt -= tokens;
      fillsOut.push({
        client_id: `${kind}_${slot}`,
        mint,
        side: 'sell',
        status: 'filled',
        reason: null,
        decided_slot: slot,
        slot,
        quote_lamports: (q.proceeds - txFee).toString(),
        token_amount: tokens.toString(),
        fee_lamports: (q.fee + q.cf).toString(),
        tx_fee_lamports: txFee.toString(),
        fee_fallback: true,
      });
      const prev = perMint.get(mint) ?? 0n;
      perMint.set(mint, prev + q.proceeds - txFee - h.cost);
    } else {
      // Write-off: the close would not cover its tx fee.
      fillsOut.push({
        client_id: `${kind}_${slot}`,
        mint,
        side: 'sell',
        status: 'filled',
        reason: null,
        decided_slot: slot,
        slot,
        quote_lamports: '0',
        token_amount: tokens.toString(),
        fee_lamports: '0',
        tx_fee_lamports: '0',
        fee_fallback: true,
      });
      const prev = perMint.get(mint) ?? 0n;
      perMint.set(mint, prev - h.cost);
    }
    holdings.delete(mint);
  };

  // Group events by slot, in chain order.
  const bySlot = new Map<number, any[]>();
  for (const e of ds.events) {
    const arr = bySlot.get(e.slot);
    if (arr === undefined) bySlot.set(e.slot, [e]);
    else arr.push(e);
  }

  // Walk every slot in the window: a fill due on a slot with no chain events must
  // still resolve on time, so slots with due fills get a (possibly empty) batch.
  for (let slot = ds.firstSlot; slot <= ds.lastSlot; slot++) {
    const events = bySlot.get(slot) ?? [];
    const hasDueFill = pending.some((p) => p.fillSlot === slot);
    if (events.length === 0 && !hasDueFill) continue;
    const fillsOut: Fill[] = [];
    let blockTime: number | null = null;

    // 1. Chain events land first: reserves move, curves complete.
    for (const e of events) {
      if (e.block_time !== null && (blockTime === null || e.block_time > blockTime)) blockTime = e.block_time;
      if (e.event === 'CreateEvent') {
        const c = curveOf(e.mint);
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.rq = 0n;
        c.rt = BigInt(e.real_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const c = curveOf(e.mint);
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.rq = BigInt(e.real_quote_reserves);
        c.rt = BigInt(e.real_token_reserves);
      } else {
        const c = curveOf(e.mint);
        c.complete = true;
        flatten(e.mint, '_complete', slot, fillsOut);
      }
    }

    // 2. Pending orders resolve at slot+2 against the post-event reserves.
    const due = pending.filter((p) => p.fillSlot === slot);
    for (const p of due) {
      pending.splice(pending.indexOf(p), 1);
      const c = curveOf(p.order.mint);
      const failKey = keyed(seed, BigInt(p.seq), BigInt(p.index));
      const isFail = (failKey % 10_000n) < BigInt(hello.fees.failed_tx_bps);
      if (isFail) {
        cash -= txFee;
        failed++;
        fillsOut.push({
          client_id: p.order.client_id, mint: p.order.mint, side: p.order.side, status: 'failed',
          reason: null, decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0',
          fee_lamports: '0', tx_fee_lamports: txFee.toString(), fee_fallback: true,
        });
        continue;
      }
      if (p.order.side === 'buy') {
        const spend = BigInt(p.order.quote_lamports);
        const cap = (p.drq * maxBps) / BPS;
        const openCount = holdings.size + pending.filter((q) => q.order.side === 'buy').length;
        if (c.complete) {
          rejected.token_complete = (rejected.token_complete ?? 0) + 1;
          fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'buy', status: 'rejected', reason: 'token_complete', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
        } else if (spend > cap) {
          rejected.max_order_size = (rejected.max_order_size ?? 0) + 1;
          fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'buy', status: 'rejected', reason: 'max_order_size', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
        } else if (!holdings.has(p.order.mint) && openCount > maxPos) {
          rejected.max_open_positions = (rejected.max_open_positions ?? 0) + 1;
          fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'buy', status: 'rejected', reason: 'max_open_positions', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
        } else if (cash < spend + txFee) {
          rejected.insufficient_cash = (rejected.insufficient_cash ?? 0) + 1;
          fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'buy', status: 'rejected', reason: 'insufficient_cash', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
        } else {
          const fill = quoteBuy(spend, c, pBps, cBps);
          // Slippage: output worse than the decision-time reserves give by more
          // than max_slippage_bps refuses the fill.
          const expected = quoteBuy(spend, { vq: p.dvq, vt: p.dvt, rq: p.drq, rt: 0n }, pBps, cBps);
          const slipOk = expected.t === 0n || fill.t * BPS >= expected.t * (BPS - BigInt(p.order.max_slippage_bps));
          if (!slipOk || fill.t <= 0n) {
            rejected.max_slippage = (rejected.max_slippage ?? 0) + 1;
            fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'buy', status: 'rejected', reason: 'max_slippage', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
          } else {
            cash -= fill.paid + txFee;
            c.vq += fill.q;
            c.vt -= fill.t;
            c.rq += fill.q;
            c.rt -= fill.t;
            const h = holdings.get(p.order.mint) ?? { tokens: 0n, cost: 0n };
            h.tokens += fill.t;
            h.cost += fill.paid + txFee;
            holdings.set(p.order.mint, h);
            fills++;
            fillsOut.push({
              client_id: p.order.client_id, mint: p.order.mint, side: 'buy', status: 'filled',
              reason: null, decided_slot: p.decidedSlot, slot, quote_lamports: (fill.paid + txFee).toString(),
              token_amount: fill.t.toString(), fee_lamports: (fill.fee + fill.cf).toString(),
              tx_fee_lamports: txFee.toString(), fee_fallback: true,
            });
          }
        }
      } else {
        const tokens = BigInt(p.order.token_amount);
        const h = holdings.get(p.order.mint);
        if (c.complete) {
          rejected.token_complete = (rejected.token_complete ?? 0) + 1;
          fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'sell', status: 'rejected', reason: 'token_complete', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
        } else if (h === undefined || h.tokens < tokens) {
          rejected.insufficient_tokens = (rejected.insufficient_tokens ?? 0) + 1;
          fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'sell', status: 'rejected', reason: 'insufficient_tokens', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
        } else {
          const q = quoteSell(tokens, c, pBps, cBps);
          const slipOk = q.proceeds * BPS >= 0n; // sells carry 10000 bps tolerance here
          if (!slipOk) {
            rejected.max_slippage = (rejected.max_slippage ?? 0) + 1;
            fillsOut.push({ client_id: p.order.client_id, mint: p.order.mint, side: 'sell', status: 'rejected', reason: 'max_slippage', decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: true });
          } else {
            cash += q.proceeds - txFee;
            c.vq += q.q;
            c.vt -= tokens;
            c.rq += q.q;
            c.rt -= tokens;
            const costShare = (h.cost * tokens) / h.tokens;
            h.tokens -= tokens;
            h.cost -= costShare;
            if (h.tokens <= 0n) holdings.delete(p.order.mint);
            fills++;
            const prev = perMint.get(p.order.mint) ?? 0n;
            perMint.set(p.order.mint, prev + q.proceeds - txFee - costShare);
            fillsOut.push({
              client_id: p.order.client_id, mint: p.order.mint, side: 'sell', status: 'filled',
              reason: null, decided_slot: p.decidedSlot, slot, quote_lamports: (q.proceeds - txFee).toString(),
              token_amount: tokens.toString(), fee_lamports: (q.fee + q.cf).toString(),
              tx_fee_lamports: txFee.toString(), fee_fallback: true,
            });
          }
        }
      }
    }

    // 3. Marks for held / pending mints, then the batch to the bot.
    const marks: Mark[] = [];
    const markMints = new Set<string>([...holdings.keys(), ...pending.map((p) => p.order.mint)]);
    for (const mint of markMints) {
      const c = curves.get(mint)!;
      marks.push({
        mint, slot,
        virtual_token_reserves: c.vt.toString(),
        virtual_quote_reserves: c.vq.toString(),
        real_token_reserves: c.rt.toString(),
        real_quote_reserves: c.rq.toString(),
      });
    }
    const account = {
      cash_lamports: cash.toString(),
      positions: [...holdings.entries()].map(([mint, h]) => ({
        mint, token_amount: h.tokens.toString(), cost_lamports: h.cost.toString(),
      })),
    };
    const batch: Batch = { type: 'batch', seq, slot, events, marks, fills: fillsOut, account };
    state.applyBatch(batch);
    const orders = state.toOrders(onBatch(state, batch));
    actionLog.push(JSON.stringify({ seq, orders }));
    state.recordOrders(orders);
    // Schedule the fills two slots out, remembering decision-time reserves.
    orders.forEach((o, i) => {
      const c = curveOf(o.mint);
      pending.push({
        order: o, seq, index: i, decidedSlot: slot, fillSlot: slot + hello.latency_slots,
        dvq: c.vq, dvt: c.vt, drq: c.rq,
      });
    });
    seq++;
    noteEquity(blockTime);
  }

  // End of data: flatten everything left open, in first-seen order.
  const flatFills: Fill[] = [];
  for (const mint of [...holdings.keys()]) flatten(mint, '_flatten', ds.lastSlot, flatFills);
  const finalEquity = equitySol();
  hourlyEquity.push(finalEquity);

  // Hourly returns and Sharpe (sample std, ddof=1) over the hourly equity marks.
  const hourlyReturns: number[] = [];
  for (let i = 1; i < hourlyEquity.length; i++) {
    const prev = hourlyEquity[i - 1]!;
    hourlyReturns.push(prev > 0 ? hourlyEquity[i]! / prev - 1 : 0);
  }
  let sharpe: number | null = null;
  if (hourlyReturns.length >= 2) {
    const mean = hourlyReturns.reduce((a, b) => a + b, 0) / hourlyReturns.length;
    const variance = hourlyReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / (hourlyReturns.length - 1);
    const std = Math.sqrt(variance);
    sharpe = std > 0 ? mean / std : (mean > 0 ? Number.POSITIVE_INFINITY : 0);
  }

  const net = BigInt(Math.round((finalEquity - 10) * 1e9));
  return {
    net, hourlyReturns, sharpe, fills,
    mints: perMint.size, failed, rejected, maxDD, minEquity, perMint, actionLog, log,
  };
}
