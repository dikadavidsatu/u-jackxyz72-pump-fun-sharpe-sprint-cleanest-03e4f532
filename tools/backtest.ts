// tools/backtest.ts — a metrics reporter for a finished (or partial)
// replay run: it reads a JSONL log and prints the numbers the Sharpe
// Sprint is ranked on, plus the housekeeping around them.
//
//   node tools/backtest.ts <log.jsonl>
//
// The log holds two kinds of lines, in time order:
//
//   equity snapshot  {"ts": 1795500000, "equity_lamports": "20000000000"}
//   fill             {"ts": 1795500060, "type": "fill", "side": "buy",
//                     "mint": "<base58>", "quote_lamports": "50000000",
//                     "token_amount": "123456789"}
//
// `ts` is unix seconds; amounts are lamports / raw token units as
// decimal strings, exactly as the harness reports them in fills.
//
// What it prints:
//   * hourly Sharpe — the ranking metric. Snapshots are bucketed by
//     hour (the last snapshot of an hour stands for it), hourly simple
//     returns are taken between consecutive buckets, and the Sharpe is
//     mean / sample-stdev of those returns. An annualised figure
//     (x sqrt(8760)) is printed beside it for orientation only.
//   * round trips — FIFO-matched per mint: a trip closes when a mint's
//     held tokens return to zero; its PnL is the cycle's sell proceeds
//     minus its buy costs. Win rate, average win and average loss
//     follow from the closed trips.
//   * max drawdown of the equity curve, and the final equity.

import { readFileSync } from 'node:fs';

interface FillLine {
  ts: number;
  side: 'buy' | 'sell';
  mint: string;
  quote: bigint;
  tokens: bigint;
}

interface Snapshot {
  ts: number;
  equity: bigint;
}

function parseLog(text: string): { fills: FillLine[]; snaps: Snapshot[] } {
  const fills: FillLine[] = [];
  const snaps: Snapshot[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const row = JSON.parse(trimmed) as Record<string, unknown>;
    const ts = typeof row.ts === 'number' ? row.ts : Number(row.ts ?? 0);
    if (row.type === 'fill') {
      fills.push({
        ts,
        side: row.side === 'sell' ? 'sell' : 'buy',
        mint: String(row.mint ?? ''),
        quote: BigInt(String(row.quote_lamports ?? '0')),
        tokens: BigInt(String(row.token_amount ?? '0')),
      });
    } else if (row.equity_lamports !== undefined) {
      snaps.push({ ts, equity: BigInt(String(row.equity_lamports)) });
    }
  }
  fills.sort((a, b) => a.ts - b.ts);
  snaps.sort((a, b) => a.ts - b.ts);
  return { fills, snaps };
}

// ------------------------------------------------------------ round trips

interface Lot {
  tokens: bigint;
  cost: bigint; // lamports paid for these tokens, fees included
}

interface Trip {
  mint: string;
  pnl: bigint;
}

function roundTrips(fills: FillLine[]): { trips: Trip[]; openMints: number } {
  const lots = new Map<string, Lot[]>();
  const cycleCost = new Map<string, bigint>();
  const cycleProceeds = new Map<string, bigint>();
  const trips: Trip[] = [];

  for (const f of fills) {
    if (f.side === 'buy') {
      const q = lots.get(f.mint) ?? [];
      q.push({ tokens: f.tokens, cost: f.quote });
      lots.set(f.mint, q);
      cycleCost.set(f.mint, (cycleCost.get(f.mint) ?? 0n) + f.quote);
    } else {
      cycleProceeds.set(f.mint, (cycleProceeds.get(f.mint) ?? 0n) + f.quote);
      let remaining = f.tokens;
      const q = lots.get(f.mint) ?? [];
      while (remaining > 0n && q.length > 0) {
        const lot = q[0];
        const take = lot.tokens < remaining ? lot.tokens : remaining;
        lot.cost -= (lot.cost * take) / lot.tokens; // pro-rata share of the lot
        lot.tokens -= take;
        remaining -= take;
        if (lot.tokens === 0n) q.shift();
      }
      lots.set(f.mint, q);
      const stillHeld = q.reduce((a, l) => a + l.tokens, 0n);
      if (stillHeld === 0n && (cycleCost.get(f.mint) ?? 0n) > 0n) {
        trips.push({
          mint: f.mint,
          pnl: (cycleProceeds.get(f.mint) ?? 0n) - (cycleCost.get(f.mint) ?? 0n),
        });
        cycleCost.set(f.mint, 0n);
        cycleProceeds.set(f.mint, 0n);
      }
    }
  }
  let openMints = 0;
  for (const q of lots.values()) if (q.some((l) => l.tokens > 0n)) openMints += 1;
  return { trips, openMints };
}

// ------------------------------------------------------------ sharpe

function hourlySharpe(snaps: Snapshot[]): { sharpe: number; returns: number[] } {
  const byHour = new Map<number, Snapshot>();
  for (const s of snaps) byHour.set(Math.floor(s.ts / 3600), s); // last wins
  const hours = [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s);
  const returns: number[] = [];
  for (let i = 1; i < hours.length; i++) {
    const prev = hours[i - 1].equity;
    if (prev > 0n) returns.push(Number(hours[i].equity - prev) / Number(prev));
  }
  if (returns.length < 2) return { sharpe: 0, returns };
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const ss = returns.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  const stdev = Math.sqrt(ss / (returns.length - 1));
  return { sharpe: stdev > 0 ? mean / stdev : 0, returns };
}

function maxDrawdown(snaps: Snapshot[]): number {
  let peak = 0n;
  let worst = 0;
  for (const s of snaps) {
    if (s.equity > peak) peak = s.equity;
    if (peak > 0n) {
      const dd = Number(peak - s.equity) / Number(peak);
      if (dd > worst) worst = dd;
    }
  }
  return worst;
}

// ------------------------------------------------------------ main

function main(): void {
  const path = process.argv[2];
  if (path === undefined) {
    console.error('usage: node tools/backtest.ts <log.jsonl>');
    process.exit(2);
  }
  const { fills, snaps } = parseLog(readFileSync(path, 'utf8'));
  const { trips, openMints } = roundTrips(fills);
  const { sharpe, returns } = hourlySharpe(snaps);
  const sol = (v: bigint) => `${(Number(v) / 1e9).toFixed(4)} SOL`;

  const wins = trips.filter((t) => t.pnl > 0n);
  const losses = trips.filter((t) => t.pnl <= 0n);
  const avg = (xs: Trip[]) =>
    xs.length === 0 ? 0n : xs.reduce((a, t) => a + t.pnl, 0n) / BigInt(xs.length);
  const totalPnl = trips.reduce((a, t) => a + t.pnl, 0n);

  console.log(`fills ${fills.length}, equity snapshots ${snaps.length}`);
  console.log(`round trips closed ${trips.length} (bar: 20), mints still open ${openMints}`);
  console.log(
    `win rate ${trips.length === 0 ? 'n/a' : `${((wins.length / trips.length) * 100).toFixed(1)}%`}` +
      `, avg win ${sol(avg(wins))}, avg loss ${sol(avg(losses))}, realised PnL ${sol(totalPnl)}`,
  );
  console.log(
    `hourly returns ${returns.map((r) => `${(r * 100).toFixed(2)}%`).join(', ') || 'n/a'}`,
  );
  console.log(
    `hourly Sharpe ${returns.length < 2 ? 'n/a (need 3+ hourly snapshots)' : sharpe.toFixed(3)}` +
      `, annualised ${(sharpe * Math.sqrt(8760)).toFixed(2)}`,
  );
  console.log(`max drawdown ${(maxDrawdown(snaps) * 100).toFixed(2)}%`);
  if (snaps.length > 0) console.log(`final equity ${sol(snaps[snaps.length - 1].equity)}`);
}

main();
