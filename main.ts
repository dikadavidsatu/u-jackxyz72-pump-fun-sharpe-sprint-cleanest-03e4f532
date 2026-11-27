// main.ts — the entrypoint the grader runs (`node /bot/main.ts`).
//
// It only wires the strategy to the wire: vendor/makefun-bot.ts owns the
// agent-fun/replay/v2 line protocol (hello / batch / done in, one reply
// per batch out, order validation, state), and strategy.ts owns every
// trading decision. Keeping the seam this thin means the same strategy
// object can be driven in-process by tools/sim.ts for local testing,
// unchanged.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
