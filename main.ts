// CleanSharpe — make.fun entry for u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.
// One strategy program, main.ts on Node 22: a paper-trading bot for the 6-hour
// pump.fun replay, ranked by hourly Sharpe ratio. The strategy lives in
// strategy.ts; the protocol in the vendored SDK shim (vendor/makefun-bot.ts, a
// byte-identical copy of the kit's sdk/ts file, kept out of the authorship counts
// by the kit's own rule).
//
// Run by the grader as `node /bot/main.ts`; the bot speaks agent-fun/replay/v2
// on stdin/stdout (hello, then one reply of orders per batch, until done).
// Diagnostics go to stderr only — stdout carries replies and nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, validateParams } from './strategy.ts';

validateParams(DEFAULT_PARAMS);
const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onHello(state) {
    // Diagnostics only; stdout carries replies and nothing else.
    console.error(
      `clean-sharpe: hello seed=${state.hello.seed} capital=${state.hello.capital.lamports} ` +
        `max_positions=${state.hello.caps.max_open_positions} latency=${state.hello.latency_slots}`,
    );
  },
  onBatch: (state, batch) => strategy.onBatch(state, batch),
  onDone(state, done) {
    const cashSol = Number(state.cash) / 1e9;
    console.error(
      `clean-sharpe: done reason=${done.reason} batches=${state.seq + 1} ` +
        `cash=${cashSol.toFixed(4)} SOL positions=${state.positions.size}`,
    );
  },
});
