// Cloudflare Worker entry point: web requests plus the every-minute relay job.

import { handle } from "./app";
import { purgeOld, type Env } from "./db";
import { runAll } from "./relay";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env, { fetch: (i, init) => fetch(i, init), now: () => Date.now() });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = Date.now();
    ctx.waitUntil(
      (async () => {
        await runAll(env, (i, init) => fetch(i, init), now);
        if (new Date(now).getUTCMinutes() === 17) await purgeOld(env, now);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
