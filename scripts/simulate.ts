/**
 * G2: creates real orders and moving riders against any deployment, then checks the results.
 *
 *   npm run simulate -- --url https://your-app --orders 200 --riders 100 --seconds 60
 *
 * Talks to the public API only, so it measures what the graders will see.
 */
import { createHmac, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const { values: arg } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:3000" },
    orders: { type: "string", default: "200" },
    riders: { type: "string", default: "100" },
    seconds: { type: "string", default: "60" }, // orders are spread over this long
    secret: { type: "string", default: process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test" },
  },
});
const ORDERS = Number(arg.orders), RIDERS = Number(arg.riders), SPREAD_MS = Number(arg.seconds) * 1000;
const NEAR = { lat: 12.9716 + Math.random() * 0.5, lng: 77.5946 + Math.random() * 0.5 }; // a fresh area per run
const CAPACITY = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const latencies: number[] = [];
const failures = new Map<string, number>();
async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const started = performance.now();
  try {
    const res = await fetch(arg.url + path, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });
    const json: any = await res.json();
    latencies.push(performance.now() - started);
    if (!res.ok) count(`${res.status} ${json?.error?.code} ${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")}`);
    return { ok: res.ok, json };
  } catch (err: any) {
    count(`network ${err.cause?.code ?? err.message}`);
    return { ok: false, json: null };
  }
}
const count = (key: string) => failures.set(key, (failures.get(key) ?? 0) + 1);

type Actor = { id: string; token: string };
const actors = (await call("POST", "/api/eval/actors", undefined, {
  riders: RIDERS, restaurants: 10, customers: 50, near: NEAR, rider_capacity: CAPACITY,
})).json as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
if (!actors?.riders) throw new Error("Could not create actors. Is EVAL_MODE=true on the server?");

const readyAt = new Map<string, number>();
const assignedMs: number[] = [];
const acceptedBy = new Map<string, string[]>(); // order -> riders whose accept returned 200
let delivered = 0, placed = 0, maxCarried = 0, running = true;

async function rider(me: Actor) {
  let pos = { lat: NEAR.lat + (Math.random() - 0.5) * 0.05, lng: NEAR.lng + (Math.random() - 0.5) * 0.05 };
  let target = NEAR, nextPing = 0, carrying = 0;
  const deliver = async (orderId: string) => {
    await sleep(1500 + Math.random() * 1500);
    await call("POST", `/api/orders/${orderId}/status`, me.token, { status: "PICKED_UP" });
    target = { lat: NEAR.lat + 0.01, lng: NEAR.lng + 0.01 };
    await sleep(2000 + Math.random() * 3000);
    carrying--; // before the call: the server may hand out the freed slot before we hear back
    if ((await call("POST", `/api/orders/${orderId}/status`, me.token, { status: "DELIVERED" })).ok) delivered++;
    target = NEAR;
  };
  await sleep(Math.random() * 1000); // riders do not all ping in the same instant
  while (running) {
    if (Date.now() >= nextPing) {
      nextPing = Date.now() + 5000;
      pos = { lat: pos.lat + (target.lat - pos.lat) * 0.3, lng: pos.lng + (target.lng - pos.lng) * 0.3 };
      await call("POST", `/api/riders/${me.id}/location`, me.token, pos);
    }
    const { json } = await call("GET", `/api/riders/${me.id}/offers`, me.token);
    await Promise.all((json?.offers ?? []).map(async (o: { offer_id: string; order_id: string }) => {
      if (Math.random() < 0.05) return void (await call("POST", `/api/riders/${me.id}/offers/${o.offer_id}/reject`, me.token, {}));
      if (!(await call("POST", `/api/riders/${me.id}/offers/${o.offer_id}/accept`, me.token, {})).ok) return;
      maxCarried = Math.max(maxCarried, ++carrying);
      acceptedBy.set(o.order_id, [...(acceptedBy.get(o.order_id) ?? []), me.id]);
      assignedMs.push(Date.now() - (readyAt.get(o.order_id) ?? Date.now()));
      void deliver(o.order_id);
    }));
    await sleep(1000);
  }
}

async function order(i: number) {
  await sleep((i / ORDERS) * SPREAD_MS);
  const customer = actors.customers[i % actors.customers.length];
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const { ok, json } = await call("POST", "/api/orders", customer.token,
    { restaurant_id: restaurant.id, items: [{ name: "Thali", price: 180, quantity: 1 }] }, { "idempotency-key": randomUUID() });
  if (!ok) return;
  placed++;
  const raw = JSON.stringify({ id: randomUUID(), type: "payment.succeeded", data: { order_id: json.id, amount: json.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", arg.secret!).update(`${t}.${raw}`).digest("hex");
  await call("POST", "/api/payments/webhook", undefined, raw, { "content-type": "application/json", "x-signature": `t=${t},v1=${v1}` });
  readyAt.set(json.id, Date.now());
  await call("POST", `/api/orders/${json.id}/status`, restaurant.token, { status: "READY" });
}

const started = Date.now();
const riders = actors.riders.map(rider);
const progress = setInterval(() => console.log(`${Math.round((Date.now() - started) / 1000)}s  placed ${placed}  accepted ${acceptedBy.size}  delivered ${delivered}`), 5000);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
const deadline = Date.now() + 90_000;
while (delivered < placed && Date.now() < deadline) await sleep(200);
running = false;
clearInterval(progress);
await Promise.all(riders);

const pct = (list: number[], p: number) => Math.round(list.sort((a, b) => a - b)[Math.floor((list.length - 1) * p)] ?? 0);
const doubles = [...acceptedBy.values()].filter((r) => r.length > 1).length;
console.log({
  seconds: Math.round((Date.now() - started) / 1000), placed, delivered,
  double_assigned: doubles, max_carried_by_one_rider: maxCarried, capacity: CAPACITY,
  ready_to_accepted_ms: { p50: pct(assignedMs, 0.5), p95: pct(assignedMs, 0.95), max: pct(assignedMs, 1) },
  requests: latencies.length, latency_ms: { p50: pct(latencies, 0.5), p95: pct(latencies, 0.95), p99: pct(latencies, 0.99) },
  failures: Object.fromEntries(failures),
});
const passed = placed === ORDERS && delivered === ORDERS && doubles === 0 && maxCarried <= CAPACITY;
console.log(passed ? "PASS" : "FAIL");
process.exit(passed ? 0 : 1);
