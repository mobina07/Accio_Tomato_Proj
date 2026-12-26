import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requireAuth, type Role, type User } from "./auth.ts";
import { isUuid, pool, tx } from "./db.ts";
import { badRequest, conflict, forbidden, notFound } from "./errors.ts";
import { etaFields, etaMinutes, type EtaInput } from "./geo.ts";
import { getPosition } from "./locations.ts";
import { closeLiveOffer } from "./offers.ts";
import { enqueueDispatch, wakeWaitingOrders } from "./queue.ts";
import { bearer, idParam, point, reply } from "./schemas.ts";
import { publishOrderChanged } from "./tracking.ts";

export type Status = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";

/** The whole state machine: from -> to -> who may do it. Anything missing is illegal. */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ["restaurant", "admin"], CANCELLED: ["customer", "restaurant", "admin"] },
  ACCEPTED: { READY: ["restaurant", "admin"], CANCELLED: ["customer", "restaurant", "admin"] },
  READY: { PICKED_UP: ["rider", "admin"], CANCELLED: ["restaurant", "admin"] }, // food is cooked: customer can't cancel
  PICKED_UP: { DELIVERED: ["rider", "admin"] },
  DELIVERED: {},
  CANCELLED: {},
};

const ORDER_SQL = `SELECT o.*, u.lat AS rest_lat, u.lng AS rest_lng, u.name AS restaurant_name
                   FROM orders o JOIN users u ON u.id = o.restaurant_id`;

export async function loadOrder(id: string): Promise<any | null> {
  if (!isUuid(id)) return null;
  const { rows } = await pool.query(`${ORDER_SQL} WHERE o.id = $1`, [id]);
  return rows[0] ?? null;
}

function assertInvolved(user: User, order: any) {
  const involved =
    user.role === "admin" || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
  if (!involved) throw forbidden("This order does not belong to you");
}

/** The single place that decides who may see an order. Also used by tracking and AI support. */
export async function loadVisibleOrder(user: User, id: string) {
  const order = await loadOrder(id);
  if (!order) throw notFound("Order");
  assertInvolved(user, order);
  return order;
}

export const etaInput = (o: any): EtaInput => ({
  status: o.status,
  restaurant: { lat: o.rest_lat, lng: o.rest_lng },
  dropoff: { lat: o.drop_lat, lng: o.drop_lng },
  hasRider: !!o.rider_id,
  acceptedAt: o.accepted_at,
  pickedUpAt: o.picked_up_at,
});

export async function presentOrder(o: any) {
  const position = o.rider_id ? await getPosition(o.rider_id) : null;
  return {
    id: o.id,
    status: o.status as Status,
    total: o.total_cents / 100,
    currency: "INR",
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    dropoff: { lat: o.drop_lat, lng: o.drop_lng },
    rider_location: position,
    ...etaFields(etaMinutes(etaInput(o), position)),
    promised_at: o.promised_at,
    placed_at: o.placed_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
  };
}

// ---------------------------------------------------------------- create

type ItemInput = { menu_item_id?: string; name?: string; price?: number; quantity?: number };
const EVAL_DEFAULT_PRICE_CENTS = 10_000;

/** The menu sets prices. Only eval restaurants (test actors) may take a price from the request. */
async function priceItems(restaurantId: string, isEval: boolean, items: ItemInput[]) {
  const { rows: menu } = await pool.query("SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = $1", [restaurantId]);
  return items.map((item) => {
    const onMenu = menu.find(
      (m) => m.id === item.menu_item_id || (item.name && m.name.toLowerCase() === item.name.toLowerCase()),
    );
    let cents: number | undefined = onMenu?.price_cents;
    if (isEval) cents = item.price !== undefined ? Math.round(item.price * 100) : (cents ?? EVAL_DEFAULT_PRICE_CENTS);
    if (cents === undefined) {
      throw badRequest("An item is not on this restaurant's menu", { item: item.menu_item_id ?? item.name });
    }
    return {
      menu_item_id: onMenu?.id ?? null,
      name: onMenu?.name ?? item.name ?? item.menu_item_id ?? "Item",
      quantity: item.quantity ?? 1,
      price: cents / 100,
    };
  });
}

/** Accepts common spellings (restaurantId, qty, drop...) and maps them to the documented names. */
function normalizeOrderBody(raw: any) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const isObj = (v: any): v is Record<string, any> => typeof v === "object" && v !== null;
  const dropoff = [
    raw.dropoff, raw.drop, raw.drop_location, raw.dropoff_location, raw.delivery_location,
    raw.delivery_address, raw.address, raw.location, raw.customer_location,
  ].find(isObj) ?? ("lat" in raw && "lng" in raw ? { lat: raw.lat, lng: raw.lng } : undefined);
  const items = Array.isArray(raw.items)
    ? raw.items.map((i: any) => !isObj(i) ? i : {
        menu_item_id: i.menu_item_id ?? i.menuItemId ?? i.item_id ?? i.id,
        name: i.name,
        price: i.price ?? i.unit_price,
        quantity: i.quantity ?? i.qty,
      })
    : raw.items;
  return { restaurant_id: raw.restaurant_id ?? raw.restaurantId, items, dropoff };
}

async function createOrder(user: User, key: string, body: any) {
  // The same key with different content is a client bug, so we compare a hash of the request.
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const replay = async () => {
    const { rows } = await pool.query(`${ORDER_SQL} WHERE o.customer_id = $1 AND o.idempotency_key = $2`, [user.id, key]);
    if (rows[0] && rows[0].request_hash !== hash) {
      throw conflict("IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different order");
    }
    return rows[0];
  };
  const existing = await replay();
  if (existing) return { order: existing, created: false };

  const { rows: [restaurant] } = isUuid(body.restaurant_id)
    ? await pool.query("SELECT id, is_eval FROM users WHERE id = $1 AND role = 'restaurant'", [body.restaurant_id])
    : { rows: [] };
  if (!restaurant) throw notFound("Restaurant");

  let dropoff = body.dropoff;
  if (!dropoff) {
    const { rows } = await pool.query("SELECT lat, lng FROM users WHERE id = $1 AND lat IS NOT NULL", [user.id]);
    dropoff = rows[0];
    if (!dropoff) throw badRequest("Send a dropoff, or save a location on your account");
  }

  const items = await priceItems(restaurant.id, restaurant.is_eval, body.items);
  const totalCents = items.reduce((sum, i) => sum + Math.round(i.price * 100) * i.quantity, 0);

  // Two identical requests can both get here. The UNIQUE constraint lets exactly one insert win.
  const { rows: inserted } = await pool.query(
    `WITH new AS (
       INSERT INTO orders (customer_id, restaurant_id, items, total_cents, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING id
     )
     INSERT INTO order_events (order_id, to_status, actor) SELECT id, 'PLACED', $9 FROM new RETURNING order_id`,
    [user.id, restaurant.id, JSON.stringify(items), totalCents, dropoff.lat, dropoff.lng, key, hash, `customer:${user.id}`],
  );
  if (!inserted[0]) return { order: await replay(), created: false };
  return { order: await loadOrder(inserted[0].order_id), created: true };
}

// ---------------------------------------------------------------- status changes

const TIMESTAMP: Partial<Record<Status, string>> = {
  ACCEPTED: "accepted_at", READY: "ready_at", PICKED_UP: "picked_up_at",
  DELIVERED: "delivered_at", CANCELLED: "cancelled_at",
};

/** Writes a transition that has already been checked. The caller holds the row lock. */
export async function writeStatus(c: import("pg").PoolClient, orderId: string, from: Status, to: Status, actor: string) {
  await c.query(
    `UPDATE orders SET status = $2, ${TIMESTAMP[to]} = clock_timestamp(),
       next_dispatch_at = CASE WHEN $2 = 'READY' THEN now() + interval '1 second' END
     WHERE id = $1`,
    [orderId, to],
  );
  await c.query("INSERT INTO order_events (order_id, from_status, to_status, actor) VALUES ($1,$2,$3,$4)", [orderId, from, to, actor]);
}

export async function changeStatus(user: User, orderId: string, to: Status) {
  if (!isUuid(orderId)) throw notFound("Order");
  const changed = await tx(async (c) => {
    const { rows } = await c.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    const order = rows[0];
    if (!order) throw notFound("Order");
    assertInvolved(user, order);

    const from = order.status as Status;
    // Payment already moved the order to ACCEPTED, so a restaurant confirming it is a no-op.
    if (from === "ACCEPTED" && to === "ACCEPTED" && user.role !== "customer") return false;

    const allowed = TRANSITIONS[from][to];
    if (!allowed) {
      throw conflict("ILLEGAL_TRANSITION", `An order cannot go from ${from} to ${to}`, {
        from, to, allowed: Object.keys(TRANSITIONS[from]),
      });
    }
    if (!allowed.includes(user.role)) throw forbidden(`A ${user.role} cannot move an order from ${from} to ${to}`);
    if (to === "ACCEPTED" && order.payment_status !== "PAID") {
      throw conflict("PAYMENT_REQUIRED", "The order can be accepted only after payment succeeds");
    }
    if (to === "PICKED_UP" && !order.rider_id) throw conflict("NO_RIDER_ASSIGNED", "No rider has accepted this order yet");

    await writeStatus(c, orderId, from, to, `${user.role}:${user.id}`);
    if (to === "DELIVERED") await closeLiveOffer(c, orderId, "COMPLETED");
    if (to === "CANCELLED") {
      await closeLiveOffer(c, orderId, "CANCELLED");
      await c.query("UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = $1 AND payment_status = 'PAID'", [orderId]);
    }
    return true;
  });
  // Side effects only after commit. Dispatch happens in the worker, never in this request.
  if (changed) {
    if (to === "READY") await enqueueDispatch([orderId]);
    if (to === "DELIVERED" || to === "CANCELLED") await wakeWaitingOrders();
    await publishOrderChanged(orderId);
  }
  return loadOrder(orderId);
}

// ---------------------------------------------------------------- routes

export async function orderRoutes(app: FastifyInstance) {
  app.post("/api/orders", {
    onRequest: requireAuth("customer"),
    preValidation: async (req) => {
      req.body = normalizeOrderBody(req.body);
    },
    schema: {
      tags: ["orders"],
      summary: "Place an order",
      description: "Retry safely with the same Idempotency-Key: you get the first order back (200) instead of a second one (201).",
      security: bearer,
      headers: {
        type: "object",
        required: ["idempotency-key"],
        properties: { "idempotency-key": { type: "string", minLength: 1, maxLength: 200 } },
      },
      body: {
        type: "object",
        required: ["restaurant_id", "items"],
        properties: {
          restaurant_id: { type: "string" },
          items: {
            type: "array", minItems: 1, maxItems: 50,
            items: {
              type: "object",
              properties: {
                menu_item_id: { type: "string", description: "From GET /api/restaurants/:id/menu" },
                name: { type: "string", minLength: 1, maxLength: 100, description: "Alternative to menu_item_id" },
                price: { type: "number", minimum: 0.01, maximum: 100000, description: "Rupees. Used only for eval restaurants; otherwise the menu price applies." },
                quantity: { type: "integer", minimum: 1, maximum: 50, default: 1 },
              },
              anyOf: [{ required: ["menu_item_id"] }, { required: ["name"] }],
            },
          },
          dropoff: { ...point, description: "Defaults to the customer's saved location" },
        },
      },
      response: { 200: reply("Already placed with this key"), 201: reply("Order placed") },
    },
  }, async (req, res) => {
    const { order, created } = await createOrder(req.user, req.headers["idempotency-key"] as string, req.body);
    res.code(created ? 201 : 200);
    return presentOrder(order);
  });

  app.get("/api/orders", {
    onRequest: requireAuth(),
    schema: { tags: ["orders"], summary: "Your 50 most recent orders", security: bearer, response: { 200: reply("Orders") } },
  }, async (req) => {
    const { rows } = await pool.query(
      `${ORDER_SQL} WHERE $2 = 'admin' OR $1 IN (o.customer_id, o.restaurant_id, o.rider_id)
       ORDER BY o.placed_at DESC LIMIT 50`,
      [req.user.id, req.user.role],
    );
    return { orders: await Promise.all(rows.map(presentOrder)) };
  });

  app.get("/api/orders/:id", {
    onRequest: requireAuth(),
    schema: { tags: ["orders"], summary: "One order with live ETA", security: bearer, params: idParam, response: { 200: reply("Order") } },
  }, async (req) => presentOrder(await loadVisibleOrder(req.user, (req.params as any).id)));

  app.post("/api/orders/:id/status", {
    onRequest: requireAuth(),
    schema: {
      tags: ["orders"],
      summary: "Move an order to its next status",
      description:
        "PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED. The restaurant sets ACCEPTED and READY, the assigned rider sets " +
        "PICKED_UP and DELIVERED. Customers can cancel until READY, restaurants until PICKED_UP. A successful payment moves " +
        "PLACED to ACCEPTED by itself.",
      security: bearer,
      params: idParam,
      body: {
        type: "object",
        required: ["status"],
        properties: { status: { type: "string", enum: Object.keys(TRANSITIONS) } },
      },
      response: { 200: reply("Updated order") },
    },
  }, async (req) => presentOrder(await changeStatus(req.user, (req.params as any).id, (req.body as any).status)));
}
