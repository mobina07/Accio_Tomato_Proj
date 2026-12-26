import { buildApp } from "./app.ts";
import { ensureAdmin } from "./auth.ts";
import { config } from "./config.ts";
import { migrate, pool } from "./db.ts";
import { startWorker } from "./dispatch.ts";
import { queue } from "./queue.ts";
import { redis, subscriber } from "./redis.ts";
import { closeAllStreams } from "./tracking.ts";

export async function start(port = config.port) {
  await migrate();
  await ensureAdmin();
  const app = await buildApp();
  const worker = config.runWorker ? startWorker() : null;
  const url = await app.listen({ port, host: "0.0.0.0" });

  const stop = async () => {
    closeAllStreams();
    await app.close();
    await worker?.stop(); // lets running jobs finish
    await queue.close();
    await pool.end();
    redis.disconnect();
    subscriber.disconnect();
  };
  return { url, stop };
}

if (import.meta.main) {
  const server = await start();
  console.log(`Tomato Live on ${server.url} (docs at /docs)`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => server.stop().then(() => process.exit(0), () => process.exit(1)));
  }
}
