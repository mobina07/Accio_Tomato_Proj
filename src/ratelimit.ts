import { AppError } from "./errors.ts";
import { redis } from "./redis.ts";

/** Fixed-window limiter. The counter lives in Redis so all instances share it. */
export async function rateLimit(who: string, max: number, windowSec: number) {
  const window = Math.floor(Date.now() / 1000 / windowSec);
  const key = `rl:${who}:${window}`;
  const results = await redis.multi().incr(key).expire(key, windowSec * 2).exec();
  const count = Number(results?.[0]?.[1] ?? 0);
  if (count > max) {
    throw new AppError(429, "RATE_LIMITED", `Too many requests. Limit is ${max} per ${windowSec} seconds.`);
  }
}
