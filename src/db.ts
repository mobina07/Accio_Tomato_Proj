import { readFile } from "node:fs/promises";
import pg from "pg";
import { config } from "./config.ts";

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 15 });
pool.on("error", (err) => console.error("idle postgres client error", err.message));

export type Db = pg.Pool | pg.PoolClient;

/** Runs fn inside one transaction. Any throw rolls everything back. */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (err) {
    // If even ROLLBACK fails the connection is broken, so drop it from the pool.
    await client.query("ROLLBACK").then(() => client.release(), () => client.release(true));
    throw err;
  }
}

export async function migrate() {
  const sql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(4217)"); // two instances booting together take turns
    await c.query(sql);
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
