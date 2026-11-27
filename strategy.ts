// strategy.ts — a selective, low-variance paper-trading strategy for the
// pump.fun bonding-curve replay (agent-fun/replay/v2), ranked by HOURLY
// Sharpe ratio over a 6-hour forward window.
//
// Why it trades the way it does
// -----------------------------
// An hourly Sharpe ranking punishes variance far more than it rewards one
// lucky moonshot: six hourly returns are averaged, and a single deep-red
// hour can erase several good ones. So this bot is built backwards from
// that scoring rule:
//
//   * SMALL, FIXED STAKES. Every entry risks the same small slice of the
//     starting capital (0.5%, clipped by the harness's per-mint size cap),
//     so no single coin can dominate an hour's return, win or lose.
//   * FEW, WELL-EVIDENCED ENTRIES. A coin must show a real tape before it
//     is bought: many trades, many distinct buyers, buy volume clearly
//     dominating sell volume, a creator who is not dumping, reserves in a
//     sane band, and a price that is grinding rather than collapsing.
//   * MECHANICAL EXITS. Every position is sold by rule, not by hope: a
//     hard stop, a trailing stop once it has run, a two-step take-profit
//     ladder (with a guard that keeps a banked winner from round-tripping
//     into a loss), a maximum hold time, and a flow-reversal exit. A coin
//     that hits the hard stop is banned for the rest of the run, and a
//     coin whose recent tape whips too widely is never entered at all.
//     Round trips stay short, which keeps each hour's PnL a sum of many
//     small, similar-sized outcomes — exactly what a Sharpe ratio likes.
//   * PACING. Entries are spread across the window (at most one per
//     batch, a minimum slot gap between them, a per-hour budget), so the
//     six hours end up with comparable activity instead of one frantic
//     hour and five idle ones. The pacing still targets well over the
//     20-round-trip ranking bar.
//   * DETERMINISM. No clock, no environment, no Math.random. The only
//     time source is the events' own timestamps; all iteration is over
//     insertion-ordered maps with explicit tie-breaks, so the harness's
//     two runs produce byte-identical action logs.
//
// The wire, the state and the order validation all belong to the vendor
// shim (vendor/makefun-bot.ts); this file only decides.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

const SOL = LAMPORTS_PER_SOL;

/** Stake per entry, as a share of the starting capital (before clipping). */
const STAKE_SHARE_OF_CAPITAL = 0.005;
/** Never send a buy smaller than this; below it the tx fees eat the edge. */
const MIN_STAKE_LAMPORTS = (SOL * 8n) / 1000n; // 0.008 SOL
/** Keep at least this many stakes of free cash untouched as a buffer. */
const CASH_BUFFER_STAKES = 2;
/** Our own ceiling on simultaneous positions, whatever the harness allows. */
const MAX_POSITIONS_OWN = 8;
/** Per-hour budget of new entries (the window has six hours). */
const MAX_ENTRIES_PER_HOUR = 9;
/** Minimum slots between two entries, so entries cannot cluster. */
const MIN_ENTRY_GAP_SLOTS = 120;
/** Hard ceiling on entries over the whole run (6h * 9 would be 54). */
const MAX_ENTRIES_TOTAL = 44;

/** A coin's tape must be at least this old, in trades, before an entry. */
const MIN_TRADES_FOR_ENTRY = 10;
/** ...and show at least this many distinct buying wallets. */
const MIN_DISTINCT_BUYERS = 6;
/** Lifetime buy quote must be at least this multiple of sell quote. */
const MIN_LIFETIME_BUY_DOMINANCE = 2.0;
/** Recent-flow buy share (last RECENT_FLOW_TRADES trades) must exceed this. */
const MIN_RECENT_BUY_SHARE = 0.55;
/** The creator's sells may be at most this share of lifetime buy quote. */
const MAX_CREATOR_SELL_SHARE = 0.02;
/** Real SOL reserves must sit inside this band for an entry. */
const MIN_REAL_RESERVE = (SOL * 3n) / 2n; // 1.5 SOL
const MAX_REAL_RESERVE = 55n * SOL;
/** Price may not be below this share of its price MOMENTUM_LOOKBACK trades ago. */
const MIN_MOMENTUM = 0.95;
/** ...nor above this multiple of it (no chasing a vertical spike). */
const MAX_MOMENTUM = 1.9;
/**
 * The recent window's price range (highest over lowest) may not exceed
 * this: a tape that whips 60%+ inside fifteen trades makes wild hours,
 * which is exactly what an hourly Sharpe ranking punishes.
 */
const MAX_RECENT_RANGE = 1.6;

/** Recent trades examined for flow and momentum. */
const RECENT_FLOW_TRADES = 15;
const MOMENTUM_LOOKBACK = 8;

/** Exit rules, as multiples of the position's cost (fees included). */
const HARD_STOP_RATIO = 0.72; // sell everything at -28%
const TRAIL_ARM_RATIO = 1.25; // trailing stop arms at +25%
const TRAIL_GIVEBACK = 0.8; // ...and fires at 80% of the peak value
const TAKE_PROFIT_RATIO = 1.45; // sell half at +45%
const FULL_EXIT_RATIO = 1.9; // sell everything at +90%
/** After the first take-profit rung, sell the rest if it sags to this. */
const POST_TP_GUARD_RATIO = 0.95; // a winner must not round-trip into a loss
const MAX_HOLD_SEC = 2400n; // 40 minutes, by event timestamps
const MAX_HOLD_SLOTS = 6000; // fallback when timestamps are absent
/** Recent sell share at or above this, while not in profit, exits. */
const FLOW_REVERSAL_SELL_SHARE = 0.75;
const FLOW_REVERSAL_MAX_RATIO = 1.05;
/** After an exit, the same mint is off-limits for this long. */
const REENTRY_COOLDOWN_SEC = 1200n; // 20 minutes

const BUY_SLIPPAGE_BPS = 600;
const EXIT_SLIPPAGE_BPS = 1200;
const TAKE_PROFIT_SLIPPAGE_BPS = 800;

// ---------------------------------------------------------------- tape

/** One observed trade on a curve, reduced to what the rules consult. */
interface TapeTrade {
  ts: bigint;
  isBuy: boolean;
  quote: bigint;
  /** virtual_quote / virtual_token after the trade, as a float. */
  price: number;
}

/** Everything this strategy remembers about one mint's tape. */
interface Tape {
  creator: Pubkey | null;
  trades: number;
  buyers: Set<Pubkey>;
  buyQuote: bigint;
  sellQuote: bigint;
  creatorSellQuote: bigint;
  /** The last RECENT_FLOW_TRADES trades, oldest first. */
  recent: TapeTrade[];
  /** Price at the first trade we saw; the grind reference. */
  firstPrice: number;
  /** Highest price seen; the top-chasing reference. */
  peakPrice: number;
}

/** Bookkeeping for one held position. */
interface Held {
  /** Event timestamp of the batch where the position first appeared. */
  openedTs: bigint;
  openedSlot: number;
  /** Highest value/cost ratio seen while held. */
  peakRatio: number;
  /** The take-profit ladder's first rung has been taken. */
  tookProfit: boolean;
}

// ---------------------------------------------------------------- helpers

function asFloat(quote: bigint, token: bigint): number {
  if (token <= 0n) return 0;
  return Number(quote) / Number(token);
}

/**
 * What selling `tokens` into the curve would gross right now, on the
 * constant-product rule the curves follow, before curve and tx fees:
 * out = vq - vq*vt/(vt + t) = vq*t/(vt + t).
 */
function grossSellValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || tokens <= 0n) return 0n;
  const vt = c.virtual_token_reserves;
  const vq = c.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (vq * tokens) / (vt + tokens);
}

function parseTs(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

// ---------------------------------------------------------------- strategy

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const exitedAt = new Map<Pubkey, bigint>(); // mint -> ts of our last exit
  const stoppedOut = new Set<Pubkey>(); // mints that hit the hard stop: banned for the run
  let nowTs = 0n; // latest event timestamp seen (the only clock we use)
  let lastEntrySlot = -1;
  let entriesTotal = 0;
  let entryHour = -1n; // hour bucket of the current entry budget
  let entriesThisHour = 0;
  let capital = 0n;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        creator: null,
        trades: 0,
        buyers: new Set<Pubkey>(),
        buyQuote: 0n,
        sellQuote: 0n,
        creatorSellQuote: 0n,
        recent: [],
        firstPrice: 0,
        peakPrice: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  /** Fold one batch's events into the tapes. Runs before any decision. */
  function observe(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint);
        if (t.creator === null) t.creator = e.creator;
        const ts = parseTs(e.timestamp);
        if (ts > nowTs) nowTs = ts;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint);
        if (t.creator === null) t.creator = e.creator;
        const ts = parseTs(e.timestamp);
        if (ts > nowTs) nowTs = ts;
        const quote = BigInt(e.sol_amount);
        const price = asFloat(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.trades += 1;
        if (t.firstPrice === 0 && price > 0) t.firstPrice = price;
        if (price > t.peakPrice) t.peakPrice = price;
        if (e.is_buy) {
          t.buyQuote += quote;
          t.buyers.add(e.user);
        } else {
          t.sellQuote += quote;
          if (t.creator !== null && e.user === t.creator) t.creatorSellQuote += quote;
        }
        t.recent.push({ ts, isBuy: e.is_buy, quote, price });
        if (t.recent.length > RECENT_FLOW_TRADES) t.recent.shift();
      }
    }
  }

  /** Buy share of quote volume over the recent window, 0..1. */
  function recentBuyShare(t: Tape): number {
    let buy = 0n;
    let all = 0n;
    for (const r of t.recent) {
      all += r.quote;
      if (r.isBuy) buy += r.quote;
    }
    if (all === 0n) return 0;
    return Number(buy) / Number(all);
  }

  /** Price now over price MOMENTUM_LOOKBACK trades ago; 1 when unknown. */
  function momentum(t: Tape): number {
    const n = t.recent.length;
    if (n <= MOMENTUM_LOOKBACK) return 1;
    const then = t.recent[n - 1 - MOMENTUM_LOOKBACK].price;
    const now = t.recent[n - 1].price;
    if (then <= 0 || now <= 0) return 1;
    return now / then;
  }

  /** Highest over lowest price inside the recent window; 1 when unknown. */
  function recentRange(t: Tape): number {
    let lo = Infinity;
    let hi = 0;
    for (const r of t.recent) {
      if (r.price <= 0) continue;
      if (r.price < lo) lo = r.price;
      if (r.price > hi) hi = r.price;
    }
    if (hi === 0 || lo === Infinity) return 1;
    return hi / lo;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  // -------------------------------------------------------------- exits

  interface ExitPlan {
    mint: Pubkey;
    tokens: bigint;
    urgency: number; // lower sells first when a batch must be trimmed
    slippageBps: number;
  }

  function planExits(state: BotState): ExitPlan[] {
    const plans: ExitPlan[] = [];
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h === undefined) continue; // first sighting is registered in onBatch
      if (hasPending(state, mint, 'sell')) continue;
      const value = grossSellValue(state, mint, pos.token_amount);
      if (pos.cost_lamports <= 0n) continue;
      const ratio = Number(value) / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;

      const t = tapes.get(mint);
      let sellShare = 0;
      let slippage = EXIT_SLIPPAGE_BPS;
      let urgency = 50;

      if (ratio <= HARD_STOP_RATIO) {
        sellShare = 1;
        urgency = 0;
        // A coin that fell through the floor once has told us what it is:
        // it is never bought again this run, whatever the cooldown says.
        stoppedOut.add(mint);
      } else if (h.peakRatio >= TRAIL_ARM_RATIO && ratio <= h.peakRatio * TRAIL_GIVEBACK) {
        sellShare = 1;
        urgency = 10;
      } else if (ratio >= FULL_EXIT_RATIO) {
        sellShare = 1;
        urgency = 20;
        slippage = TAKE_PROFIT_SLIPPAGE_BPS;
      } else if (!h.tookProfit && ratio >= TAKE_PROFIT_RATIO) {
        sellShare = 0.5;
        urgency = 30;
        slippage = TAKE_PROFIT_SLIPPAGE_BPS;
      } else if (h.tookProfit && ratio <= POST_TP_GUARD_RATIO) {
        // Half the win is banked; do not let the other half round-trip.
        sellShare = 1;
        urgency = 25;
      } else if (nowTs > 0n && h.openedTs > 0n && nowTs - h.openedTs >= MAX_HOLD_SEC) {
        sellShare = 1;
        urgency = 40;
      } else if (nowTs === 0n && state.slot - h.openedSlot >= MAX_HOLD_SLOTS) {
        sellShare = 1;
        urgency = 40;
      } else if (
        t !== undefined &&
        t.recent.length >= 10 &&
        ratio < FLOW_REVERSAL_MAX_RATIO &&
        1 - recentBuyShare(t) >= FLOW_REVERSAL_SELL_SHARE
      ) {
        sellShare = 1;
        urgency = 35;
      }

      if (sellShare === 0) continue;
      const tokens = sellShare === 1 ? pos.token_amount : pos.token_amount / 2n;
      if (tokens <= 0n) continue;
      if (sellShare === 0.5) h.tookProfit = true;
      plans.push({ mint, tokens, urgency, slippageBps: slippage });
    }
    plans.sort((a, b) => a.urgency - b.urgency || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    return plans;
  }

  // -------------------------------------------------------------- entries

  /** A deterministic quality score for ranking entry candidates. */
  function entryScore(t: Tape): number {
    const dominance = t.sellQuote > 0n ? Number(t.buyQuote) / Number(t.sellQuote) : 9;
    return Math.min(dominance, 9) * 100 + Math.min(t.buyers.size, 40) + recentBuyShare(t) * 10;
  }

  function planEntry(state: BotState): OrderInput | null {
    if (entriesTotal >= MAX_ENTRIES_TOTAL) return null;
    if (lastEntrySlot >= 0 && state.slot - lastEntrySlot < MIN_ENTRY_GAP_SLOTS) return null;

    // The per-hour budget follows the events' own timestamps.
    const hour = nowTs > 0n ? nowTs / 3600n : -1n;
    if (hour !== entryHour) {
      entryHour = hour;
      entriesThisHour = 0;
    }
    if (hour >= 0n && entriesThisHour >= MAX_ENTRIES_PER_HOUR) return null;

    const positionCap = Math.min(state.hello.caps.max_open_positions, MAX_POSITIONS_OWN);
    if (state.committedPositionCount() >= positionCap) return null;

    const baseStake = BigInt(Math.floor(Number(capital) * STAKE_SHARE_OF_CAPITAL));
    if (state.freeCashLamports() < baseStake * BigInt(CASH_BUFFER_STAKES + 1)) return null;

    let best: { mint: Pubkey; score: number; stake: bigint } | null = null;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || curve.created_slot === null) continue;
      if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;

      // A hard stop bans the mint for the rest of the run.
      if (stoppedOut.has(mint)) continue;
      // Re-entry cooldown after our own exit.
      const lastExit = exitedAt.get(mint);
      if (lastExit !== undefined && nowTs > 0n && nowTs - lastExit < REENTRY_COOLDOWN_SEC) continue;

      // The tape must prove itself.
      if (t.trades < MIN_TRADES_FOR_ENTRY) continue;
      if (t.buyers.size < MIN_DISTINCT_BUYERS) continue;
      if (t.sellQuote > 0n && Number(t.buyQuote) / Number(t.sellQuote) < MIN_LIFETIME_BUY_DOMINANCE) continue;
      if (recentBuyShare(t) < MIN_RECENT_BUY_SHARE) continue;
      if (t.buyQuote > 0n && Number(t.creatorSellQuote) / Number(t.buyQuote) > MAX_CREATOR_SELL_SHARE) continue;
      const mom = momentum(t);
      if (mom < MIN_MOMENTUM || mom > MAX_MOMENTUM) continue;
      if (recentRange(t) > MAX_RECENT_RANGE) continue; // too wild for a clean hour

      // Reserves in the sane band: real money in, room still to run.
      const real = curve.real_quote_reserves;
      if (real < MIN_REAL_RESERVE || real > MAX_REAL_RESERVE) continue;

      // Size: the fixed stake, clipped by the harness's per-mint cap.
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_STAKE_LAMPORTS) continue;
      const stake = baseStake < cap ? baseStake : cap;
      if (stake < MIN_STAKE_LAMPORTS) continue;

      const score = entryScore(t);
      if (best === null || score > best.score || (score === best.score && mint < best.mint)) {
        best = { mint, score, stake };
      }
    }
    if (best === null) return null;

    lastEntrySlot = state.slot;
    entriesTotal += 1;
    if (hour >= 0n) entriesThisHour += 1;
    return {
      side: 'buy',
      mint: best.mint,
      quote_lamports: best.stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  // -------------------------------------------------------------- bot

  return {
    onHello(state: BotState): void {
      capital = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      observe(batch);

      // Register first sightings of held positions (their buy filled in an
      // earlier batch; the account is the first place they are visible).
      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) {
          held.set(mint, { openedTs: nowTs, openedSlot: state.slot, peakRatio: 1, tookProfit: false });
        }
      }
      // Forget positions the account no longer reports (sold, completed or
      // flattened by the harness) and start their re-entry cooldown.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint, 'sell')) {
          held.delete(mint);
          if (nowTs > 0n) exitedAt.set(mint, nowTs);
        }
      }

      const orders: OrderInput[] = [];
      for (const plan of planExits(state)) {
        orders.push({
          side: 'sell',
          mint: plan.mint,
          token_amount: plan.tokens,
          max_slippage_bps: plan.slippageBps,
        });
      }
      const entry = planEntry(state);
      if (entry !== null) orders.push(entry);

      // Stay comfortably inside the harness's per-batch order cap; exits
      // were planned first, so trimming drops the entry before any exit.
      const cap = state.hello.caps.max_orders_per_batch;
      return orders.slice(0, Math.max(0, cap));
    },
  };
}
