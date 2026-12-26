/** Each test file gets its own database and Redis index, so files can run in parallel. */
import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { Redis } from "ioredis";

const PG = process.env.TEST_PG_URL ?? "postgres://tomato:tomato@localhost:55432";
const REDIS = process.env.TEST_REDIS_URL ?? "redis://localhost:56379";
export const SECRET = "whsec_aiopen_r2_test";
export const NEAR = { lat: 12.9716, lng: 77.5946 };

/** redisDb must be different in every test file (1 to 15). Env is set before the app is imported. */
export async function startTestServer(redisDb: number, env: Record<string, string> = {}) {
  const name = `tomato_test_${redisDb}`;
  const admin = new pg.Client(`${PG}/postgres`);
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const r = new Redis(`${REDIS}/${redisDb}`);
  await r.flushdb();
  r.disconnect();

  Object.assign(process.env, {
    DATABASE_URL: `${PG}/${name}`, REDIS_URL: `${REDIS}/${redisDb}`, EVAL_MODE: "true", PAYMENT_WEBHOOK_SECRET: SECRET,
    ADMIN_EMAIL: "admin@tomato.test", ADMIN_PASSWORD: "admin-password", RATE_LIMIT_PER_10S: "100000", ANTHROPIC_API_KEY: "", ...env,
  });
  const { start } = await import("../src/server.ts");
  const { pool } = await import("../src/db.ts");
  const server = await start(0);
  const base = `http://127.0.0.1:${new URL(server.url).port}`;
  return { ...api(base), base, pool, stop: server.stop };
}

export type Actor = { id: string; token: string };
export type Res = { status: number; body: any };

export function api(base: string) {
  const call = async (method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const get = (path: string, token?: string) => call("GET", path, token);
  const post = (path: string, token?: string, body: unknown = {}, headers = {}) => call("POST", path, token, body, headers);

  const actors = async (riders: number, restaurants: number, customers: number, rider_capacity = 2) =>
    (await post("/api/eval/actors", undefined, { riders, restaurants, customers, near: NEAR, rider_capacity })).body as
      { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] };

  const placeOrder = (customer: Actor, restaurant: Actor, key: string = randomUUID(), extra = {}) =>
    post("/api/orders", customer.token, { restaurant_id: restaurant.id, items: [{ name: "Dosa", price: 120.5, quantity: 2 }], ...extra },
      { "idempotency-key": key });

  const webhook = (event: unknown, opts: { t?: number; secret?: string; signature?: string } = {}) => {
    const raw = JSON.stringify(event);
    const t = opts.t ?? Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", opts.secret ?? SECRET).update(`${t}.${raw}`).digest("hex");
    return call("POST", "/api/payments/webhook", undefined, raw, { "x-signature": opts.signature ?? `t=${t},v1=${v1}` });
  };
  const pay = (order: { id: string; total: number }, id: string = randomUUID()) =>
    webhook({ id, type: "payment.succeeded", data: { order_id: order.id, amount: order.total } });

  const setStatus = (order: { id: string }, who: Actor, status: string) => post(`/api/orders/${order.id}/status`, who.token, { status });

  /** Place, pay and mark READY. */
  const readyOrder = async (customer: Actor, restaurant: Actor, extra = {}) => {
    const { body: order } = await placeOrder(customer, restaurant, undefined, extra);
    await pay(order);
    const res = await setStatus(order, restaurant, "READY");
    if (res.status !== 200) throw new Error(`READY failed: ${JSON.stringify(res.body)}`);
    return order;
  };
  const ping = (rider: Actor, kmNorth = 0) =>
    post(`/api/riders/${rider.id}/location`, rider.token, { lat: NEAR.lat + kmNorth / 111.2, lng: NEAR.lng });
  const offers = async (rider: Actor) =>
    (await get(`/api/riders/${rider.id}/offers`, rider.token)).body.offers as { offer_id: string; order_id: string }[];
  const accept = (rider: Actor, offerId: string) => post(`/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);

  return { get, post, call, actors, placeOrder, webhook, pay, setStatus, readyOrder, ping, offers, accept };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until fn returns something truthy. */
export async function until<T>(fn: () => Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Opens the SSE stream and collects its events. */
export function track(base: string, orderId: string, token: string) {
  const events: any[] = [];
  const abort = new AbortController();
  const done = (async () => {
    const res = await fetch(`${base}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
    let buffer = "";
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const parts = buffer.split("\n\n");
      buffer = parts.pop()!;
      for (const part of parts) {
        const data = part.split("\n").find((l) => l.startsWith("data: "));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
  })().catch(() => {});
  return { events, done, close: () => abort.abort() };
}
