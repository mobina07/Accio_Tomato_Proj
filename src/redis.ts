import { Redis } from "ioredis";
import { config } from "./config.ts";

/** Normal commands. */
export const redis = new Redis(config.redisUrl);
/** A connection in subscribe mode cannot run other commands, so tracking gets its own. */
export const subscriber = new Redis(config.redisUrl);

for (const c of [redis, subscriber]) c.on("error", (err: Error) => console.error("redis error", err.message));
