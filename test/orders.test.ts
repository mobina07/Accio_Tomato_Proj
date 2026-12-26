import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { startTestServer, type Actor } from "./helpers.ts";

let s: Awaited<ReturnType<typeof startTestServer>>;
let customer: Actor, other: Actor, restaurant: Actor, rider: Actor;
before(async () => {
  s = await startTestServer(1);
  const a = await s.actors(1, 1, 2);
  [customer, other] = a.customers;
  [restaurant] = a.restaurants;
  [rider] = a.riders;
});
after(() => s.stop());

const isError = (r: { status: number; body: any }, status: number, code?: string) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  assert.equal(typeof r.body.error.code, "string");
  assert.equal(typeof r.body.error.message, "string");
  if (code) assert.equal(r.body.error.code, code);
};

describe("auth and validation", () => {
  test("register, login, wrong password, duplicate email, no self-made admins", async () => {
    const me = { name: "Asha", email: "Asha@example.com", password: "long-password", role: "customer" };
    assert.equal((await s.post("/api/auth/register", undefined, me)).status, 201);
    isError(await s.post("/api/auth/register", undefined, me), 409, "EMAIL_TAKEN");
    const login = await s.post("/api/auth/login", undefined, { email: "asha@example.com", password: "long-password" });
    assert.equal(login.status, 200);
    assert.equal((await s.get("/api/orders", login.body.token)).status, 200);
    isError(await s.post("/api/auth/login", undefined, { email: me.email, password: "nope-nope" }), 401);
    isError(await s.post("/api/auth/register", undefined, { ...me, email: "x@y.zz", role: "admin" }), 400);
  });

  test("missing, forged and wrong-role tokens", async () => {
    isError(await s.get("/api/orders"), 401);
    isError(await s.get("/api/orders", "a.b.c"), 401);
    const [h, p] = customer.token.split(".");
    isError(await s.get("/api/orders", `${h}.${p}.AAAA`), 401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${p}.`;
    isError(await s.get("/api/orders", none), 401);
    isError(await s.placeOrder(restaurant, restaurant), 403);
    isError(await s.get("/api/ops/delays", customer.token), 403);
  });

  test("bad input gives 400 with field details", async () => {
    const key = { "idempotency-key": "bad" };
    const r = await s.post("/api/orders", customer.token, { restaurant_id: restaurant.id, items: [] }, key);
    isError(r, 400, "VALIDATION_ERROR");
    assert.ok(r.body.error.details.length);
    isError(await s.post("/api/orders", customer.token, { items: [{ name: "x" }] }, key), 400);
    isError(await s.placeOrder(customer, restaurant, "k", { items: [{ name: "x", price: 5, quantity: -1 }] }), 400);
    isError(await s.placeOrder(customer, restaurant, "k", { dropoff: { lat: 900, lng: 0 } }), 400);
    isError(await s.placeOrder(customer, { id: randomUUID(), token: "" }), 404);
    isError(await s.call("POST", "/api/orders", customer.token, "{broken", key), 400);
    isError(await s.post(`/api/riders/${rider.id}/location`, rider.token, { lat: "12", lng: 77 }), 400);
    isError(await s.get("/api/nope"), 404);
  });

  test("docs are served", async () => {
    assert.equal((await fetch(`${s.base}/docs`)).status, 200);
    const spec = (await s.get("/docs/json")).body;
    for (const p of ["/api/orders", "/api/orders/{id}/track", "/api/riders/{id}/offers/{offerId}/accept", "/api/payments/webhook"]) {
      assert.ok(spec.paths[p], p);
    }
  });
});

describe("order creation", () => {
  test("needs an Idempotency-Key", async () => {
    isError(await s.post("/api/orders", customer.token, { restaurant_id: restaurant.id, items: [{ name: "x", price: 1 }] }), 400);
  });

  test("20 parallel requests with one key create one order", async () => {
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 20 }, () => s.placeOrder(customer, restaurant, key)));
    assert.equal(new Set(all.map((r) => r.body.id)).size, 1);
    assert.equal(all.filter((r) => r.status === 201).length, 1);
    const { rows } = await s.pool.query("SELECT count(*)::int n FROM orders WHERE idempotency_key = $1", [key]);
    assert.equal(rows[0].n, 1);
    assert.equal(all[0].body.total, 241);
    assert.equal(all[0].body.status, "PLACED");
  });

  test("same key: different body is refused, different customer is independent", async () => {
    const key = randomUUID();
    const first = await s.placeOrder(customer, restaurant, key);
    isError(await s.placeOrder(customer, restaurant, key, { items: [{ name: "Idli", price: 10 }] }), 409, "IDEMPOTENCY_KEY_REUSED");
    const second = await s.placeOrder(other, restaurant, key);
    assert.equal(second.status, 201);
    assert.notEqual(second.body.id, first.body.id);
  });

  test("a real restaurant's menu sets the price, whatever the client sends", async () => {
    const reg = await s.post("/api/auth/register", undefined, {
      name: "Real", email: "real@example.com", password: "long-password", role: "restaurant", location: { lat: 12.97, lng: 77.59 },
    });
    const item = await s.post(`/api/restaurants/${reg.body.id}/menu`, reg.body.token, { name: "Biryani", price: 250 });
    const order = await s.placeOrder(customer, reg.body, undefined, { items: [{ menu_item_id: item.body.id, price: 1, quantity: 2 }] });
    assert.equal(order.body.total, 500);
    isError(await s.placeOrder(customer, reg.body, undefined, { items: [{ name: "Not on menu", price: 1 }] }), 400);
  });
});

describe("state machine", () => {
  test("every pair of statuses follows the transition table", async () => {
    const { TRANSITIONS } = await import("../src/orders.ts");
    const admin = (await s.post("/api/auth/login", undefined, { email: "admin@tomato.test", password: "admin-password" })).body;
    const all = Object.keys(TRANSITIONS) as (keyof typeof TRANSITIONS)[];
    const { body: order } = await s.placeOrder(customer, restaurant);
    for (const from of all) {
      for (const to of all) {
        if (TRANSITIONS[from][to] || (from === "ACCEPTED" && to === "ACCEPTED")) continue;
        await s.pool.query("UPDATE orders SET status = $2 WHERE id = $1", [order.id, from]);
        isError(await s.setStatus(order, admin, to), 409, "ILLEGAL_TRANSITION");
      }
    }
  });

  test("unpaid orders cannot be accepted", async () => {
    const { body: order } = await s.placeOrder(customer, restaurant);
    isError(await s.setStatus(order, restaurant, "ACCEPTED"), 409, "PAYMENT_REQUIRED");
  });

  test("roles and ownership", async () => {
    const { body: order } = await s.placeOrder(customer, restaurant);
    isError(await s.get(`/api/orders/${order.id}`, other.token), 403);
    isError(await s.setStatus(order, other, "CANCELLED"), 403);
    isError(await s.setStatus(order, rider, "PICKED_UP"), 403);
    isError(await s.get(`/api/orders/${randomUUID()}`, customer.token), 404);
    isError(await s.get("/api/orders/not-a-uuid", customer.token), 404);
    await s.pay(order);
    isError(await s.setStatus(order, customer, "READY"), 403);
    assert.equal((await s.setStatus(order, restaurant, "ACCEPTED")).status, 200); // confirming is harmless
  });

  test("cancellation: customer until READY, refund when paid", async () => {
    const { body: a } = await s.placeOrder(customer, restaurant);
    await s.pay(a);
    const cancelled = await s.setStatus(a, customer, "CANCELLED");
    assert.equal(cancelled.body.status, "CANCELLED");
    assert.equal(cancelled.body.payment_status, "REFUND_PENDING");
    const b = await s.readyOrder(customer, restaurant);
    isError(await s.setStatus(b, customer, "CANCELLED"), 403);
    assert.equal((await s.setStatus(b, restaurant, "CANCELLED")).status, 200);
  });
});
