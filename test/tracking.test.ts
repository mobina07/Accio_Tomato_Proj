import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sleep, startTestServer, track, until } from "./helpers.ts";

let s: Awaited<ReturnType<typeof startTestServer>>;
before(async () => void (s = await startTestServer(4)));
after(() => s.stop());

test("a customer follows an order from placement to delivery with a falling ETA", async () => {
  const { riders: [rider], restaurants: [rest], customers: [cust] } = await s.actors(1, 1, 1);
  const { body: order } = await s.placeOrder(cust, rest, undefined, { dropoff: { lat: 13.0016, lng: 77.5946 } });
  const t = track(s.base, order.id, cust.token);
  const saw = (match: (e: any) => boolean, what: string) => until(async () => t.events.find(match), what);

  assert.equal((await saw((e) => e.type === "snapshot", "snapshot")).status, "PLACED");
  await s.pay(order);
  await saw((e) => e.status === "ACCEPTED", "ACCEPTED");
  await s.ping(rider, 1);
  await s.setStatus(order, rest, "READY");
  await saw((e) => e.status === "READY", "READY");
  const offer = await until(async () => (await s.offers(rider))[0], "offer");
  await s.accept(rider, offer.offer_id);
  await saw((e) => e.rider?.id === rider.id, "rider assigned");
  await s.ping(rider, 0);
  await saw((e) => e.type === "location", "first location");
  await s.setStatus(order, rider, "PICKED_UP");
  await saw((e) => e.status === "PICKED_UP", "PICKED_UP");

  const start = t.events.length;
  for (const km of [0.5, 1, 1.5, 2, 2.5, 3]) await s.ping(rider, km);
  await until(async () => t.events.length >= start + 6, "six pings");
  const etas = t.events.slice(start).map((e) => e.eta_seconds);
  for (let i = 1; i < etas.length; i++) assert.ok(etas[i] < etas[i - 1], `ETA should fall: ${etas}`);
  assert.ok(Math.abs(t.events.at(-1).rider_location.lat - 12.9986) < 0.001);

  await s.setStatus(order, rider, "DELIVERED");
  await t.done; // the server closes the stream itself
  assert.equal(t.events.at(-1).status, "DELIVERED");
  assert.equal(t.events.at(-1).eta_seconds, 0);
});

test("only people on the order can track it, and ?token= works", async () => {
  const { restaurants: [rest], customers: [cust, other] } = await s.actors(0, 1, 2);
  const { body: order } = await s.placeOrder(cust, rest);
  assert.equal((await s.get(`/api/orders/${order.id}/track`, other.token)).status, 403);
  assert.equal((await s.get(`/api/orders/${order.id}/track`)).status, 401);
  const res = await fetch(`${s.base}/api/orders/${order.id}/track?token=${cust.token}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/event-stream/);
  await res.body!.cancel();
  assert.equal((await s.get(`/api/orders/${order.id}?token=${cust.token}`)).status, 401, "?token= is only for tracking");
});

test("two viewers share one subscription, and one leaving does not cut off the other", async () => {
  const { restaurants: [rest], customers: [cust] } = await s.actors(0, 1, 1);
  const { body: order } = await s.placeOrder(cust, rest);
  const a = track(s.base, order.id, cust.token);
  const b = track(s.base, order.id, rest.token);
  await until(async () => a.events.length && b.events.length, "both snapshots");
  a.close();
  await sleep(150);
  await s.pay(order);
  await until(async () => b.events.some((e) => e.status === "ACCEPTED"), "update for the second viewer");
  b.close();
});
