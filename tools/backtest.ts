// Local backtest of strategy.ts on the kit's sample dataset with the local engine
// (tools/sim.ts, my own port of the kit's replay market model).
//
//   node tools/backtest.ts <kit dir> ['{"stakeSol":0.1}'] [--trips] [--sweep]
//
// Prints hourly Sharpe (the ranking metric), net PnL, fills, distinct round-tripped
// coins at >=0.01 SOL, max drawdown and rejects, then repeats the run to confirm
// the action stream is deterministic. --sweep runs a small grid over the knobs
// that mattered most in the first pass and prints one line per cell.

import { createHash } from 'node:crypto';
import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate } from './sim.ts';

const SLUG = 'u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532';

const kit = process.argv[2];
if (kit === undefined) {
  console.error('usage: node tools/backtest.ts <kit dir> [params json] [--trips] [--sweep]');
  process.exit(2);
}
const overrides = process.argv[3] !== undefined && process.argv[3].startsWith('{') ? (JSON.parse(process.argv[3]) as Partial<Params>) : {};
const showTrips = process.argv.includes('--trips');
const doSweep = process.argv.includes('--sweep');

const ds = loadDataset(kit);
const seed = phaseSeed(SLUG, 'dev', ds.sha256);

function run(params: Params) {
  const strategy = createStrategy(params);
  const hello = makeHello(seed);
  const r1 = simulate(ds, hello, (s, b) => strategy.onBatch(s, b));
  const strategy2 = createStrategy(params);
  const r2 = simulate(ds, makeHello(seed), (s, b) => strategy2.onBatch(s, b));
  const log1 = createHash('sha256').update(r1.actionLog.join('\n')).digest('hex');
  const log2 = createHash('sha256').update(r2.actionLog.join('\n')).digest('hex');
  return { r: r1, deterministic: log1 === log2 };
}

function fmt(r: ReturnType<typeof run>['r']): string {
  const netSol = Number(r.net) / 1e9;
  const sharpe = r.sharpe === null ? 'n/a' : (Number.isFinite(r.sharpe) ? r.sharpe.toFixed(3) : 'inf');
  const hrs = r.hourlyReturns.map((x) => (x * 100).toFixed(2)).join(',');
  return (
    `sharpe=${sharpe} net=${netSol.toFixed(4)} SOL fills=${r.fills} coins=${r.mints} ` +
    `maxDD=${(r.maxDD * 100).toFixed(2)}% minEq=${r.minEquity.toFixed(3)} failed=${r.failed} rejects=${JSON.stringify(r.rejected)} ` +
    `hourly%=[${hrs}]`
  );
}

if (doSweep) {
  // Grid over the hybrid mix first (which entry modes), then the shared exit
  // levels. Sharpe first, net PnL second.
  const cells: Partial<Params>[] = [
    { useBusy: true, useGrind: false },
    { useBusy: false, useGrind: true },
    { useBusy: true, useGrind: true },
  ];
  for (const tp2Gain of [0.18, 0.25, 0.4]) {
    for (const stopLoss of [0.06, 0.1]) {
      cells.push({ tp2Gain, stopLoss });
    }
  }
  for (const busyStakeSol of [0.01, 0.02, 0.04]) {
    cells.push({ busyStakeSol });
  }
  for (const grindStakeSol of [0.03, 0.05, 0.08]) {
    cells.push({ grindStakeSol });
  }
  for (const c of cells) {
    const params = { ...DEFAULT_PARAMS, ...c };
    const { r, deterministic } = run(params);
    console.log(`${JSON.stringify(c)} -> ${fmt(r)} det=${deterministic}`);
  }
} else {
  const params = { ...DEFAULT_PARAMS, ...overrides };
  const { r, deterministic } = run(params);
  console.log(fmt(r));
  console.log(`deterministic=${deterministic}`);
  if (showTrips) {
    const sorted = [...r.perMint.entries()].sort((a, b) => (a[1] > b[1] ? -1 : 1));
    const top = sorted.slice(0, 10).map(([m, v]) => `${m.slice(0, 8)}:${(Number(v) / 1e9).toFixed(3)}`).join(' ');
    const bottom = sorted.slice(-10).map(([m, v]) => `${m.slice(0, 8)}:${(Number(v) / 1e9).toFixed(3)}`).join(' ');
    const wins = sorted.filter(([, v]) => v > 0n).length;
    const top3 = sorted.slice(0, 3).reduce((a, [, v]) => a + Number(v), 0);
    console.log(`coins=${sorted.length} winning=${wins} top3_share=${sorted.length > 0 && Number(r.net) !== 0 ? (top3 / Number(r.net)).toFixed(2) : 'n/a'}`);
    console.log(`top10: ${top}`);
    console.log(`bottom10: ${bottom}`);
  }
}
