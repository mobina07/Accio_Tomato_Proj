/**
 * Realtime gateway. Any instance can publish; the instance holding the customer's
 * connection hears it through Redis pub/sub and forwards it as a server-sent event.
 */
import type { FastifyInstance } from "fastify";
import { requireAuth } from "./auth.ts";
import { etaFields, etaMinutes } from "./geo.ts";
import { getPosition, riderChannel, type RiderPosition } from "./locations.ts";
import { etaInput, loadVisibleOrder, loadOrder } from "./orders.ts";
import { redis, subscriber } from "./redis.ts";
import { bearer, idParam } from "./schemas.ts";

const orderChannel = (orderId: string) => `order:${orderId}`;
export const publishOrderChanged = (orderId: string) => redis.publish(orderChannel(orderId), "changed");

type Listener = (message: string) => void;
const listeners = new Map<string, Set<Listener>>();

subscriber.on("message", (channel: string, message: string) => {
  listeners.get(channel)?.forEach((fn) => fn(message));
});

/** One Redis subscription per channel, however many customers are watching it. */
async function listen(channel: string, fn: Listener) {
  let set = listeners.get(channel);
  if (!set) listeners.set(channel, (set = new Set()));
  set.add(fn);
  await subscriber.subscribe(channel); // subscribing again to the same channel is harmless
  return () => {
    set.delete(fn);
    if (set.size === 0 && listeners.get(channel) === set) {
      listeners.delete(channel);
      subscriber.unsubscribe(channel).catch(() => {});
    }
  };
}

const openStreams = new Set<() => void>();
export const closeAllStreams = () => openStreams.forEach((close) => close());

export async function trackingRoutes(app: FastifyInstance) {
  app.get("/api/orders/:id/track", {
    onRequest: requireAuth(),
    schema: {
      tags: ["tracking"],
      summary: "Live order stream (server-sent events)",
      description:
        "Sends a `snapshot` event at once, then `status` on every order change and `location` on every rider ping. " +
        "All events carry the same JSON: `{type, order_id, status, rider, rider_location, eta_seconds, eta_minutes, at}`. " +
        "The stream closes after DELIVERED or CANCELLED. Browsers using EventSource can pass `?token=` instead of the header.",
      security: bearer,
      params: idParam,
      querystring: { type: "object", properties: { token: { type: "string" } } },
      response: { 200: { description: "text/event-stream", type: "string" } },
    },
  }, async (req, reply) => {
    let order = await loadVisibleOrder(req.user, (req.params as { id: string }).id);
    let position: RiderPosition | null = null;
    let closed = false;
    let stopRider: (() => void) | null = null;

    reply.hijack();
    const out = reply.raw;
    out.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // stops proxies from holding events back
    });
    out.write("retry: 2000\n\n");

    const send = (type: "snapshot" | "status" | "location") => {
      if (closed) return;
      const data = {
        type,
        order_id: order.id,
        status: order.status,
        rider: order.rider_id ? { id: order.rider_id, ...position } : null,
        rider_location: position && { lat: position.lat, lng: position.lng },
        ...etaFields(etaMinutes(etaInput(order), position)),
        at: new Date().toISOString(),
      };
      out.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      if (order.status === "DELIVERED" || order.status === "CANCELLED") close();
    };

    // Rider ping: the message has everything we need, so no database read.
    const onPing = (message: string) => {
      position = JSON.parse(message);
      send("location");
    };

    const refresh = async (type: "snapshot" | "status") => {
      const before = order.rider_id;
      order = (await loadOrder(order.id))!;
      if (order.rider_id && (order.rider_id !== before || !stopRider)) {
        stopRider?.();
        stopRider = await listen(riderChannel(order.rider_id), onPing);
        position = await getPosition(order.rider_id);
      }
      send(type);
      if (closed) stopRider?.(); // the customer left while we were subscribing
    };
    // Refreshes run one after another so events keep their sequence.
    let chain: Promise<unknown> = Promise.resolve();
    const queueRefresh = (type: "snapshot" | "status") => {
      chain = chain.then(() => (closed ? undefined : refresh(type))).catch((err) => {
        req.log.error(err);
        close(); // the browser reconnects and gets a fresh snapshot
      });
    };

    let stopOrder: (() => void) | null = null;
    const heartbeat = setInterval(() => out.write(": ping\n\n"), 15_000);
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      stopOrder?.();
      stopRider?.();
      openStreams.delete(close);
      out.end();
    }
    openStreams.add(close);
    out.on("close", close);

    // Subscribe first, then read, so a change in between is not missed.
    stopOrder = await listen(orderChannel(order.id), () => queueRefresh("status"));
    if (closed) return stopOrder();
    queueRefresh("snapshot");
  });
}
