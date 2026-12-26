import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "./config.ts";
import { isUuid, tx } from "./db.ts";
import { AppError, badRequest, notFound } from "./errors.ts";
import { etaMinutes } from "./geo.ts";
import { requireAuth } from "./auth.ts";
import { etaInput, loadVisibleOrder, writeStatus } from "./orders.ts";
import { bearer, idParam, reply } from "./schemas.ts";
import { publishOrderChanged } from "./tracking.ts";

const badSignature = (msg: string) => new AppError(401, "INVALID_SIGNATURE", msg);

/** Header format: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
export function verifySignature(header: unknown, rawBody: Buffer, nowSec = Date.now() / 1000) {
  const match = typeof header === "string" && /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) throw badSignature("X-Signature is missing or malformed");
  const [, t, v1] = match;
  const expected = createHmac("sha256", config.webhookSecret).update(`${t}.`).update(rawBody).digest();
  // Constant-time compare, so response timing does not leak how many bytes matched.
  if (!timingSafeEqual(expected, Buffer.from(v1, "hex"))) throw badSignature("Signature does not match");
  // The timestamp is part of the signed text, so an attacker cannot refresh an old capture.
  if (Math.abs(nowSec - Number(t)) > config.webhookToleranceSec) throw badSignature("Signature timestamp is too old");
}

const PROMISE_BUFFER_MIN = 10;

async function applyPayment(event: { id: string; type: string; data: { order_id: string; amount: number } }) {
  const { order_id: orderId, amount } = event.data;
  if (!isUuid(orderId)) throw notFound("Order");
  return tx(async (c) => {
    const { rows } = await c.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    const order = rows[0];
    if (!order) throw notFound("Order");

    // Recorded in the same transaction as its effect: both happen or neither does.
    const first = await c.query(
      "INSERT INTO payment_events (id, type, order_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [event.id, event.type, orderId],
    );
    if (!first.rowCount) return "duplicate";
    if (Math.round(amount * 100) !== order.total_cents) {
      throw new AppError(422, "AMOUNT_MISMATCH", "Paid amount does not match the order total");
    }
    if (order.payment_status !== "PENDING") return "already_paid";

    if (order.status === "CANCELLED") { // paid after cancelling: owe a refund, stay cancelled
      await c.query("UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = $1", [orderId]);
      return "refund_pending";
    }
    const { rows: [place] } = await c.query("SELECT lat AS rest_lat, lng AS rest_lng FROM users WHERE id = $1", [order.restaurant_id]);
    const promiseMin = etaMinutes(etaInput({ ...order, ...place }), null)! + PROMISE_BUFFER_MIN;
    await c.query(
      "UPDATE orders SET payment_status = 'PAID', promised_at = now() + make_interval(secs => $2) WHERE id = $1",
      [orderId, promiseMin * 60],
    );
    await writeStatus(c, orderId, "PLACED", "ACCEPTED", "payment-webhook");
    return "accepted";
  });
}

/**
 * The mock payment provider: "charges" the customer, then sends a signed webhook, as a real one would.
 * It goes through the public webhook route, so the signature is checked like any other.
 */
export async function mockProviderRoutes(app: FastifyInstance) {
  if (!config.evalMode) return; // never let people mark orders as paid on a real system
  app.post("/api/payments/mock/:id/pay", {
    onRequest: requireAuth("customer"),
    schema: {
      tags: ["payments"], summary: "Mock provider: pay for an order and send the signed webhook",
      security: bearer, params: idParam, response: { 200: reply("The webhook's response") },
    },
  }, async (req, res) => {
    const order = await loadVisibleOrder(req.user, (req.params as { id: string }).id);
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: order.id, amount: order.total_cents / 100 },
    });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", config.webhookSecret).update(`${t}.${payload}`).digest("hex");
    const hook = await app.inject({
      method: "POST", url: "/api/payments/webhook", payload,
      headers: { "content-type": "application/json", "x-signature": `t=${t},v1=${v1}` },
    });
    res.code(hook.statusCode as 200); // the cast only satisfies the typed schema; errors pass through
    return hook.json();
  });
}

export async function paymentRoutes(app: FastifyInstance) {
  // The signature covers the exact bytes sent, so this plugin keeps the body as a raw Buffer.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.post("/api/payments/webhook", {
    schema: {
      tags: ["payments"],
      summary: "Signed payment webhook",
      description:
        'Body: `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. ' +
        "Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, \"<t>.<raw body>\")>`. " +
        "Signatures older than 5 minutes are rejected. A repeated event id returns 200 with `duplicate: true` and changes nothing.",
      response: { 200: reply("Received") },
    },
  }, async (req) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    verifySignature(req.headers["x-signature"], raw); // before parsing: never trust unsigned input

    let event: any;
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      throw badRequest("Body is not valid JSON");
    }
    if (typeof event?.id !== "string" || !event.id || typeof event.type !== "string") {
      throw badRequest("Event needs a string id and type");
    }
    if (event.type !== "payment.succeeded") return { received: true, duplicate: false, result: "ignored" };
    if (typeof event.data?.order_id !== "string" || typeof event.data?.amount !== "number") {
      throw badRequest("data.order_id and data.amount are required");
    }
    const result = await applyPayment(event);
    if (result === "accepted" || result === "refund_pending") await publishOrderChanged(event.data.order_id);
    return { received: true, duplicate: result === "duplicate", result };
  });
}
