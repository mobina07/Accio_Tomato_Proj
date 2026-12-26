/** G1: dispatch races. Offers live 2 seconds here instead of 30 so expiry can be tested quickly. */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { sleep, startTestServer, until, type Actor } from "./helpers.ts";

let s: Awaited<ReturnType<typeof startTestServer>>;
before(async () => void (s = await startTestServer(Number(process.env.TEST_SLOT ?? 3), { OFFER_TTL_SECONDS: "2", RIDER_OFFLINE_SECONDS: "4", DISPATCH_RETRY_SECONDS: "1" })));
after(() => s.stop());

// Finish leftovers so riders and orders from one test do not leak into the next.
beforeEach(async () => {
  const { redis } = await import("../src/redis.ts");
  await redis.del("riders:geo", "riders:seen");
  const { tx } = await import("../src/db.ts");
  await tx(async (c) => {
    // Orders first: that waits for any dispatch still running and stops new ones.
    await c.query("UPDATE orders SET status = 'CANCELLED' WHERE status IN ('READY','PICKED_UP')");
    await c.query("UPDATE offers SET status = 'CANCELLED' WHERE status IN ('PENDING','ACCEPTED')");
    await c.query("UPDATE riders SET load = 0");
  });
});

const firstOffer = (rider: Actor, orderId?: string) =>
  until(async () => (await s.offers(rider)).find((o) => !orderId || o.order_id === orderId), "an offer");

/** The promises the brief makes, checked directly in the database. */
async function assertInvariants() {
  const two = await s.pool.query("SELECT order_id FROM offers WHERE status IN ('PENDING','ACCEPTED') GROUP BY 1 HAVING count(*) > 1");
  assert.equal(two.rowCount, 0, "an order is live with two riders");
  const drift = await s.pool.query(
    `SELECT r.id, r.load, r.capacity, count(f.id)::int AS live_offers, min(f.created_at) AS since FROM riders r LEFT JOIN offers f ON f.rider_id = r.id AND f.status IN ('PENDING','ACCEPTED')
     GROUP BY r.id HAVING r.load <> count(f.id) OR count(f.id) > r.capacity`,
  );
  assert.deepEqual(drift.rows, [], "a rider's load is wrong or above capacity");
}

test("the nearest rider in the radius gets the offer", async () => {
  const { riders: [far, near, outside], restaurants: [rest], customers: [cust] } = await s.actors(3, 1, 1);
  await Promise.all([s.ping(far, 3), s.ping(near, 0.4), s.ping(outside, 9)]);
  const order = await s.readyOrder(cust, rest);
  const offer = await firstOffer(near, order.id);
  assert.equal((await s.offers(far)).length, 0);
  assert.equal((await s.offers(outside)).length, 0);
  assert.equal((await s.accept(near, offer.offer_id)).status, 200);
  assert.equal((await s.accept(near, offer.offer_id)).status, 200, "a retried accept is idempotent");
  assert.equal((await s.get(`/api/orders/${order.id}`, cust.token)).body.rider_id, near.id);
  assert.equal((await s.accept(far, offer.offer_id)).status, 404, "another rider cannot use the offer");
});

test("after the timeout the offer moves on and the late accept fails", async () => {
  const { riders: [a, b], restaurants: [rest], customers: [cust] } = await s.actors(2, 1, 1);
  await Promise.all([s.ping(a, 0.2), s.ping(b, 1)]);
  const order = await s.readyOrder(cust, rest);
  const old = await firstOffer(a, order.id);
  const next = await firstOffer(b, order.id);
  const late = await s.accept(a, old.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, "OFFER_EXPIRED");
  assert.equal((await s.accept(b, next.offer_id)).status, 200);
  await assertInvariants();
});

test("a rejected offer goes to the next rider at once", async () => {
  const { riders: [a, b], restaurants: [rest], customers: [cust] } = await s.actors(2, 1, 1);
  await Promise.all([s.ping(a, 0.2), s.ping(b, 1)]);
  const order = await s.readyOrder(cust, rest);
  const offer = await firstOffer(a, order.id);
  await s.post(`/api/riders/${a.id}/offers/${offer.offer_id}/reject`, a.token);
  await firstOffer(b, order.id);
});

test("accept racing with expiry: exactly one side wins, 15 times", async () => {
  const { riders, restaurants: [rest], customers: [cust] } = await s.actors(15, 1, 1, 1);
  await Promise.all(riders.map((r, i) => s.ping(r, 0.1 + i * 0.05)));
  const { expireOffer } = await import("../src/offers.ts");
  await Promise.all(riders.map(() => s.readyOrder(cust, rest)));
  await Promise.all(riders.map(async (r) => {
    const offer = await firstOffer(r);
    await s.pool.query("UPDATE offers SET expires_at = clock_timestamp() + interval '15 ms' WHERE id = $1", [offer.offer_id]);
    await sleep(10 + Math.random() * 10);
    const [res] = await Promise.all([s.accept(r, offer.offer_id), expireOffer(offer.offer_id)]);
    const { rows: [row] } = await s.pool.query(
      "SELECT f.status, o.rider_id FROM offers f JOIN orders o ON o.id = f.order_id WHERE f.id = $1", [offer.offer_id]);
    if (res.status === 200) assert.deepEqual(row, { status: "ACCEPTED", rider_id: r.id });
    else {
      assert.equal(res.status, 409);
      assert.notEqual(row.status, "ACCEPTED");
      assert.notEqual(row.rider_id, r.id);
    }
  }));
  await assertInvariants();
});

test("30 workers dispatching the same order make one offer", async () => {
  const { riders, restaurants: [rest], customers: [cust] } = await s.actors(10, 1, 1);
  await Promise.all(riders.map((r, i) => s.ping(r, i * 0.1)));
  const order = await s.readyOrder(cust, rest);
  const { dispatchOrder } = await import("../src/dispatch.ts");
  await Promise.all(Array.from({ length: 30 }, () => dispatchOrder(order.id)));
  const { rows } = await s.pool.query("SELECT count(*)::int n FROM offers WHERE order_id = $1", [order.id]);
  assert.equal(rows[0].n, 1);
  await assertInvariants();
});

test("capacity holds: 1 rider with room for 2, 10 orders at once", async () => {
  const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(1, 1, 1, 2);
  await s.ping(rider);
  await Promise.all(Array.from({ length: 10 }, () => s.readyOrder(cust, rest)));
  const got = await until(async () => { const o = await s.offers(rider); return o.length === 2 ? o : null; }, "two offers");
  await Promise.all(got.map((o) => s.accept(rider, o.offer_id)));
  await sleep(1500);
  assert.equal((await s.offers(rider)).length, 0, "no third offer while full");
  await assertInvariants();

  await s.setStatus({ id: got[0].order_id }, rider, "PICKED_UP");
  await s.setStatus({ id: got[0].order_id }, rider, "DELIVERED");
  await s.ping(rider);
  await firstOffer(rider); // the freed slot is used again
  await assertInvariants();
});

test("a silent rider goes offline and gets nothing until they ping again", async () => {
  const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(1, 1, 1);
  await s.ping(rider);
  assert.equal((await s.get(`/api/riders/${rider.id}`, rider.token)).body.online, true);
  await sleep(4200);
  assert.equal((await s.get(`/api/riders/${rider.id}`, rider.token)).body.online, false);
  const order = await s.readyOrder(cust, rest);
  await sleep(1200);
  assert.equal((await s.offers(rider)).length, 0);
  await s.ping(rider);
  await firstOffer(rider, order.id);
});

test("cancelling withdraws the offer and frees the rider", async () => {
  const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(1, 1, 1, 1);
  await s.ping(rider);
  const order = await s.readyOrder(cust, rest);
  const offer = await firstOffer(rider, order.id);
  await s.setStatus(order, rest, "CANCELLED");
  assert.equal((await s.accept(rider, offer.offer_id)).body.error.code, "OFFER_CANCELLED");
  await assertInvariants();
});

test("the sweeper recovers an order whose queue job was lost", async () => {
  const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(1, 1, 1);
  await s.ping(rider);
  const { body: order } = await s.placeOrder(cust, rest);
  await s.pay(order);
  // As if the process died right after commit, before the job was enqueued.
  await s.pool.query("UPDATE orders SET status = 'READY', ready_at = now(), next_dispatch_at = now() WHERE id = $1", [order.id]);
  await firstOffer(rider, order.id);
});

test("batching: same restaurant and close drop-offs go to the rider already coming", async () => {
  const { riders: [a, b], restaurants: [rest], customers: [cust] } = await s.actors(2, 1, 1);
  await s.ping(a, 0.4);
  const first = await s.readyOrder(cust, rest);
  await s.accept(a, (await firstOffer(a, first.id)).offer_id);
  await s.ping(b, 0.2); // b is now a little nearer
  const second = await s.readyOrder(cust, rest);
  await firstOffer(a, second.id);
  // A far drop-off is not on the same route, so plain nearest-first applies.
  const third = await s.readyOrder(cust, rest, { dropoff: { lat: 13.05, lng: 77.5946 } });
  await firstOffer(b, third.id);
});
