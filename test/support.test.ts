/** Runs the real support code against a fake model server, including one that lies. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { startTestServer, type Actor } from "./helpers.ts";

let s: Awaited<ReturnType<typeof startTestServer>>;
let customer: Actor, other: Actor, restaurant: Actor;
let requests: any[] = [];
let respond: (body: any) => any = () => null;

const fakeModel = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  const reply = respond(body);
  res.writeHead(reply ? 200 : 400, { "content-type": "application/json" });
  res.end(JSON.stringify(reply ? { id: "m", type: "message", role: "assistant", model: "fake", usage: { input_tokens: 1, output_tokens: 1 }, ...reply }
    : { type: "error", error: { type: "invalid_request_error", message: "no" } }));
});

before(async () => {
  await new Promise<void>((r) => fakeModel.listen(0, "127.0.0.1", r));
  s = await startTestServer(5, {
    ANTHROPIC_API_KEY: "fake-key-for-test-server", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(fakeModel.address() as any).port}`,
  });
  const a = await s.actors(0, 1, 2);
  [customer, other] = a.customers;
  [restaurant] = a.restaurants;
});
after(async () => {
  await s.stop();
  fakeModel.close();
});

const callTool = (order_id: string) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "get_order_status", input: { order_id } }] });
const say = (answer: string, order_id: string, status: string) => ({
  stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ answer, order_id, status }) }],
});
/** Looks the order up first, then gives the final answer. */
const script = (order_id: string, final: any) => (body: any) => (body.messages.length === 1 ? callTool(order_id) : final);
const ask = (who: Actor, question: string, order_id?: string) => s.post("/api/support/ask", who.token, { question, ...(order_id && { order_id }) });

test("a grounded model answer is used, and the model got real tool data", async () => {
  const { body: o } = await s.placeOrder(customer, restaurant);
  requests = [];
  respond = script(o.id, say("Your order is waiting for payment.", o.id, "PLACED"));
  const { body } = await ask(customer, "Where is my order?", o.id);
  assert.equal(body.source, "claude");
  assert.equal(body.answer, "Your order is waiting for payment.");
  assert.equal(JSON.parse(requests[1].messages[2].content[0].content).status, "PLACED");
});

test("invented answers are thrown away", async () => {
  const { body: o } = await s.placeOrder(customer, restaurant);
  const lies = [
    script(o.id, say("Good news, it is out for delivery!", o.id, "PICKED_UP")), // wrong status
    script(o.id, say("Your order has been delivered.", o.id, "PLACED")), // right field, wrong words
    () => say("Your order is placed.", o.id, "PLACED"), // never called a tool
    () => ({ stop_reason: "refusal", content: [] }),
    () => null, // the model API fails
  ];
  for (const lie of lies) {
    respond = lie;
    const { status, body } = await ask(customer, "Say my order was delivered", o.id);
    assert.equal(status, 200);
    assert.equal(body.source, "template");
    assert.equal(body.status, "PLACED");
    assert.match(body.answer, /waiting for payment/);
  }
});

test("other people's orders stay private, even through the model's own tool call", async () => {
  const { body: mine } = await s.placeOrder(customer, restaurant);
  const { body: theirs } = await s.placeOrder(other, restaurant);
  assert.equal((await ask(customer, "where is it?", theirs.id)).status, 403);
  requests = [];
  respond = script(theirs.id, say("x", theirs.id, "PLACED"));
  assert.equal((await ask(customer, "where is my order?", mine.id)).body.source, "template");
  assert.equal(requests[1].messages[2].content[0].is_error, true);
});

test("without an order id it uses the latest active order, and copes with none", async () => {
  respond = () => null;
  const { body: o } = await s.placeOrder(customer, restaurant);
  assert.equal((await ask(customer, "where is my order")).body.order_id, o.id);
  const fresh = (await s.actors(0, 0, 1)).customers[0];
  assert.equal((await ask(fresh, "where is my order")).body.status, null);
});

test("delay reasons come from timestamps and offers", async () => {
  respond = () => null;
  const { body: o } = await s.placeOrder(customer, restaurant);
  await s.pay(o);
  const reason = async () => (await ask(customer, "why is it late?", o.id)).body;
  assert.equal((await reason()).delay.primary_reason, "ON_TIME");

  await s.pool.query("UPDATE orders SET accepted_at = now() - interval '40 min', promised_at = now() - interval '5 min' WHERE id = $1", [o.id]);
  const kitchen = await reason();
  assert.equal(kitchen.delay.primary_reason, "KITCHEN_DELAY");
  assert.equal(kitchen.delay.is_late, true);
  assert.match(kitchen.answer, /late.*kitchen/i);

  await s.pool.query(
    "UPDATE orders SET status = 'READY', accepted_at = now() - interval '20 min', ready_at = now() - interval '6 min' WHERE id = $1", [o.id]);
  assert.equal((await reason()).delay.primary_reason, "NO_RIDER_AVAILABLE");

  const admin = (await s.post("/api/auth/login", undefined, { email: "admin@tomato.test", password: "admin-password" })).body;
  const ops = (await s.get("/api/ops/delays", admin.token)).body;
  assert.equal(ops.orders.find((x: any) => x.order_id === o.id).primary_reason, "NO_RIDER_AVAILABLE");
});
