/** Riders, restaurants, and the eval hook that creates test actors. */
import type { FastifyInstance } from "fastify";
import { requireAuth, signToken, type Role, type User } from "./auth.ts";
import { config } from "./config.ts";
import { isUuid, pool, tx } from "./db.ts";
import { forbidden, notFound } from "./errors.ts";
import { countOnline, getPosition, nearestOnlineRiders, saveLocation } from "./locations.ts";
import { acceptOffer, pendingOffers, rejectOffer } from "./offers.ts";
import { rateLimit } from "./ratelimit.ts";
import { bearer, idParam, point, reply } from "./schemas.ts";
import type { Point } from "./geo.ts";

function assertSelf(user: User, id: string) {
  if (user.id !== id) throw forbidden("You can only act as yourself");
}

const offerParams = {
  type: "object",
  required: ["id", "offerId"],
  properties: { id: { type: "string" }, offerId: { type: "string" } },
};

export async function riderRoutes(app: FastifyInstance) {
  app.post("/api/riders/:id/location", {
    onRequest: requireAuth("rider"),
    schema: {
      tags: ["riders"], summary: "Location ping (every 5 seconds)", security: bearer, params: idParam, body: point,
      description: "Keeps the rider online. After 60 silent seconds they are offline and get no offers.",
      response: { 200: reply("Stored") },
    },
  }, async (req) => {
    const { id } = req.params as { id: string };
    assertSelf(req.user, id);
    const { lat, lng } = req.body as Point;
    return { ok: true, ...(await saveLocation(id, { lat, lng })) };
  });

  app.get("/api/riders/:id", {
    onRequest: requireAuth("rider", "admin"),
    schema: { tags: ["riders"], summary: "Online state, last position and load", security: bearer, params: idParam, response: { 200: reply("Rider") } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    if (req.user.role !== "admin") assertSelf(req.user, id);
    const { rows } = isUuid(id) ? await pool.query("SELECT id, capacity, load FROM riders WHERE id = $1", [id]) : { rows: [] };
    if (!rows[0]) throw notFound("Rider");
    const position = await getPosition(id);
    return { ...rows[0], online: position?.online ?? false, last_position: position };
  });

  app.get("/api/riders/nearby", {
    onRequest: requireAuth("admin"),
    schema: {
      tags: ["ops"], summary: "Online riders near a point, nearest first (admin)", security: bearer,
      querystring: {
        type: "object", required: ["lat", "lng"],
        properties: Object.fromEntries(["lat", "lng", "radius_km"].map((k) => [k, { type: "string", pattern: "^-?\\d{1,3}(\\.\\d+)?$" }])),
      },
      response: { 200: reply("Riders") },
    },
  }, async (req) => {
    const q = req.query as Record<string, string>;
    const center = { lat: Number(q.lat), lng: Number(q.lng) };
    const riders = await nearestOnlineRiders(center, Number(q.radius_km ?? config.dispatchRadiusKm));
    return {
      online_total: await countOnline(),
      riders: riders.map((r) => ({ id: r.riderId, distance_km: r.distanceKm, last_seen: new Date(r.seenAt).toISOString() })),
    };
  });

  app.get("/api/riders/:id/offers", {
    onRequest: requireAuth("rider"),
    schema: { tags: ["riders"], summary: "Offers waiting for this rider", security: bearer, params: idParam, response: { 200: reply("Pending offers") } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    assertSelf(req.user, id);
    return { offers: await pendingOffers(id) };
  });

  app.post("/api/riders/:id/offers/:offerId/accept", {
    onRequest: requireAuth("rider"),
    schema: {
      tags: ["riders"], summary: "Accept an offer within 30 seconds", security: bearer, params: offerParams,
      description: "409 OFFER_EXPIRED after the deadline. Repeating a successful accept returns the same 200.",
      response: { 200: reply("Order assigned") },
    },
  }, async (req) => {
    const p = req.params as { id: string; offerId: string };
    assertSelf(req.user, p.id);
    return acceptOffer(p.id, p.offerId);
  });

  app.post("/api/riders/:id/offers/:offerId/reject", {
    onRequest: requireAuth("rider"),
    schema: { tags: ["riders"], summary: "Decline an offer; it goes to the next rider", security: bearer, params: offerParams, response: { 200: reply("Declined") } },
  }, async (req) => {
    const p = req.params as { id: string; offerId: string };
    assertSelf(req.user, p.id);
    return rejectOffer(p.id, p.offerId);
  });
}

export async function restaurantRoutes(app: FastifyInstance) {
  app.get("/api/restaurants", {
    schema: { tags: ["restaurants"], summary: "Restaurants (first 100)", response: { 200: reply("Restaurants") } },
  }, async () => {
    const { rows } = await pool.query(
      "SELECT id, name, lat, lng FROM users WHERE role = 'restaurant' AND NOT is_eval ORDER BY name LIMIT 100",
    );
    return { restaurants: rows };
  });

  app.get("/api/restaurants/:id/menu", {
    schema: { tags: ["restaurants"], summary: "Menu with prices", params: idParam, response: { 200: reply("Menu") } },
  }, async (req) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw notFound("Restaurant");
    const { rows } = await pool.query("SELECT id, name, price_cents FROM menu_items WHERE restaurant_id = $1 ORDER BY name", [id]);
    return { items: rows.map((r) => ({ id: r.id, name: r.name, price: r.price_cents / 100 })) };
  });

  app.post("/api/restaurants/:id/menu", {
    onRequest: requireAuth("restaurant"),
    schema: {
      tags: ["restaurants"], summary: "Add a menu item", security: bearer, params: idParam,
      body: {
        type: "object", required: ["name", "price"],
        properties: { name: { type: "string", minLength: 1, maxLength: 100 }, price: { type: "number", minimum: 0.01, maximum: 100000 } },
      },
      response: { 201: reply("Menu item") },
    },
  }, async (req, res) => {
    const { id } = req.params as { id: string };
    assertSelf(req.user, id);
    const { name, price } = req.body as { name: string; price: number };
    const { rows } = await pool.query(
      "INSERT INTO menu_items (restaurant_id, name, price_cents) VALUES ($1,$2,$3) RETURNING id", [id, name, Math.round(price * 100)],
    );
    res.code(201);
    return { id: rows[0].id, name, price };
  });
}

export async function evalRoutes(app: FastifyInstance) {
  if (!config.evalMode) return; // the route does not exist unless EVAL_MODE=true
  const count = { type: "integer", minimum: 0, maximum: 1000, default: 0 };

  app.post("/api/eval/actors", {
    schema: {
      tags: ["eval"],
      summary: "Create test actors with tokens",
      description:
        "Restaurants are placed exactly at `near`. Customers get a saved home about 1.5 km away, used when an order has no dropoff. " +
        "Riders start offline and come online with their first location ping.",
      body: {
        type: "object", required: ["near"],
        properties: { riders: count, restaurants: count, customers: count, near: point, rider_capacity: { type: "integer", minimum: 1, maximum: 10, default: 2 } },
      },
      response: { 200: reply("Actors") },
    },
  }, async (req) => {
    await rateLimit(`eval:${req.ip}`, 60, 60);
    const b = req.body as { riders: number; restaurants: number; customers: number; near: Point; rider_capacity: number };

    return tx(async (c) => {
      const create = async (role: Role, n: number, at: Point | null) => {
        const { rows } = await c.query(
          `INSERT INTO users (role, name, lat, lng, is_eval)
           SELECT $1, 'Eval ' || $1 || ' ' || i, $3, $4, true FROM generate_series(1, $2::int) i RETURNING id`,
          [role, n, at?.lat ?? null, at?.lng ?? null],
        );
        return rows.map((r) => ({ id: r.id as string, token: signToken({ id: r.id, role }) }));
      };
      const riders = await create("rider", b.riders, null);
      const restaurants = await create("restaurant", b.restaurants, b.near);
      const customers = await create("customer", b.customers, { lat: b.near.lat + 0.01, lng: b.near.lng + 0.01 });

      await c.query("INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2", [riders.map((r) => r.id), b.rider_capacity]);
      await c.query(
        `INSERT INTO menu_items (restaurant_id, name, price_cents)
         SELECT r, m.name, m.price FROM unnest($1::uuid[]) r,
           (VALUES ('Margherita Pizza', 29900), ('Paneer Wrap', 14900), ('Masala Chai', 4900)) m(name, price)`,
        [restaurants.map((r) => r.id)],
      );
      return { riders: riders.map((r) => ({ ...r, capacity: b.rider_capacity })), restaurants, customers };
    });
  });
}
