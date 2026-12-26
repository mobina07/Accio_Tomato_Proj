import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { startTestServer, type Actor } from "./helpers.ts";

let s: Awaited<ReturnType<typeof startTestServer>>;
let customer: Actor, restaurant: Actor;
before(async () => {
  s = await startTestServer(2);
  const a = await s.actors(0, 1, 1);
  [customer] = a.customers;
  [restaurant] = a.restaurants;
});
after(() => s.stop());

const place = async () => (await s.placeOrder(customer, restaurant)).body;
const read = async (id: string) => (await s.get(`/api/orders/${id}`, customer.token)).body;
const event = (o: any, id: string = randomUUID()) => ({ id, type: "payment.succeeded", data: { order_id: o.id, amount: o.total } });

test("a valid webhook pays and accepts the order", async () => {
  const o = await place();
  assert.equal((await s.webhook(event(o))).status, 200);
  const after = await read(o.id);
  assert.equal(after.status, "ACCEPTED");
  assert.equal(after.payment_status, "PAID");
  assert.ok(after.promised_at);
});

test("forged, stale, future, missing and malformed signatures are rejected", async () => {
  const o = await place();
  const now = Math.floor(Date.now() / 1000);
  for (const opts of [
    { secret: "wrong" }, { t: now - 400 }, { t: now + 400 }, { signature: "" }, { signature: "garbage" },
    { signature: `t=${now},v1=${"0".repeat(64)}` }, { signature: `t=${now},v1=abcd` },
  ]) {
    const r = await s.webhook(event(o), opts);
    assert.equal(r.status, 401, JSON.stringify(opts));
    assert.equal(r.body.error.code, "INVALID_SIGNATURE");
  }
  assert.equal((await read(o.id)).status, "PLACED");
});

test("a signature does not carry over to a changed body", async () => {
  const { createHmac } = await import("node:crypto");
  const o = await place();
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", "whsec_aiopen_r2_test").update(`${t}.${JSON.stringify(event(o, "a"))}`).digest("hex");
  assert.equal((await s.webhook(event(o, "b"), { signature: `t=${t},v1=${v1}` })).status, 401);
});

test("10 parallel copies of one event take effect once", async () => {
  const o = await place();
  const e = event(o);
  const all = await Promise.all(Array.from({ length: 10 }, () => s.webhook(e)));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(all.filter((r) => !r.body.duplicate).length, 1);
  const { rows } = await s.pool.query("SELECT count(*)::int n FROM order_events WHERE order_id = $1 AND to_status = 'ACCEPTED'", [o.id]);
  assert.equal(rows[0].n, 1);
});

test("wrong amount is refused and does not use up the event id", async () => {
  const o = await place();
  const id = randomUUID();
  const r = await s.webhook({ ...event(o, id), data: { order_id: o.id, amount: 1 } });
  assert.equal(r.status, 422);
  assert.equal((await read(o.id)).status, "PLACED");
  assert.equal((await s.webhook(event(o, id))).body.result, "accepted");
});

test("paying a cancelled order marks a refund and keeps it cancelled", async () => {
  const o = await place();
  await s.setStatus(o, customer, "CANCELLED");
  await s.pay(o);
  const after = await read(o.id);
  assert.equal(after.status, "CANCELLED");
  assert.equal(after.payment_status, "REFUND_PENDING");
});

test("the mock provider pays through the signed webhook, for the owner only", async () => {
  const o = await place();
  const stranger = (await s.actors(0, 0, 1)).customers[0];
  assert.equal((await s.post(`/api/payments/mock/${o.id}/pay`, stranger.token)).status, 403);
  assert.equal((await s.post(`/api/payments/mock/${o.id}/pay`, customer.token)).body.result, "accepted");
  assert.equal((await read(o.id)).payment_status, "PAID");
});

test("unknown order, unknown type and bad body", async () => {
  assert.equal((await s.webhook(event({ id: randomUUID(), total: 5 }))).status, 404);
  assert.equal((await s.webhook({ id: "x", type: "payment.failed", data: {} })).body.result, "ignored");
  assert.equal((await s.webhook({ hello: 1 })).status, 400);
});
