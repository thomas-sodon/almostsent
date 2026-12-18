// Cloudflare Worker entry point: web requests, the every-minute relay job, and a daily clean-up.

import { handle } from "./app";
import { purgeOld, type Env } from "./db";
import { runAll } from "./relay";

// Must match the second cron in wrangler.toml. (Not exported: a Worker entry may only export handlers.)
const PURGE_CRON = "17 4 * * *";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env, { fetch: (i, init) => fetch(i, init), now: () => Date.now() });
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    // Its own invocation, so a busy relay run can't crowd it out.
    if (controller.cron === PURGE_CRON) await purgeOld(env, Date.now());
    else await runAll(env, (i, init) => fetch(i, init), () => Date.now());
  },
} satisfies ExportedHandler<Env>;
