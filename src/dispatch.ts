import { Worker } from "bullmq";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { distanceKm } from "./geo.ts";
import { nearestOnlineRiders, pruneSilentRiders } from "./locations.ts";
import { expireOffer, tryOffer } from "./offers.ts";
import { enqueueDispatch, enqueueExpiry, QUEUE_NAME, queueConnection, type DispatchJob } from "./queue.ts";

/** Riders to try for this order, best first. */
async function rankRiders(order: any): Promise<string[]> {
  const nearby = await nearestOnlineRiders({ lat: order.rest_lat, lng: order.rest_lng }, config.dispatchRadiusKm);
  if (!nearby.length) return [];

  const { rows } = await pool.query(
    `SELECT r.id,
            (SELECT count(*)::int FROM offers f WHERE f.order_id = $1 AND f.rider_id = r.id) AS times_offered,
            (SELECT json_agg(json_build_object('lat', o.drop_lat, 'lng', o.drop_lng)) FROM orders o
              WHERE o.rider_id = r.id AND o.status = 'READY' AND o.restaurant_id = $3) AS same_pickup_drops
     FROM riders r WHERE r.id = ANY($2) AND r.load < r.capacity`,
    [order.id, nearby.map((r) => r.riderId), order.restaurant_id],
  );
  const info = new Map(rows.map((r) => [r.id, r]));
  const dropoff = { lat: order.drop_lat, lng: order.drop_lng };

  return nearby
    .filter((r) => info.has(r.riderId))
    .map((r) => {
      const { times_offered, same_pickup_drops } = info.get(r.riderId);
      // Batching: this rider is already coming to the same restaurant for a nearby drop-off.
      const canBatch = (same_pickup_drops ?? []).some((d: any) => distanceKm(d, dropoff) <= config.batchDropKm);
      return { id: r.riderId, times_offered, score: r.distanceKm - (canBatch ? config.batchBonusKm : 0) };
    })
    // Riders who have not seen this order come first, then nearest first.
    .sort((a, b) => a.times_offered - b.times_offered || a.score - b.score)
    .map((r) => r.id);
}

export async function dispatchOrder(orderId: string) {
  const { rows } = await pool.query(
    `SELECT o.*, u.lat AS rest_lat, u.lng AS rest_lng FROM orders o JOIN users u ON u.id = o.restaurant_id
     WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')`,
    [orderId],
  );
  if (!rows[0]) return;
  for (const riderId of await rankRiders(rows[0])) {
    // The ranking was a snapshot. tryOffer re-checks everything under locks.
    if ((await tryOffer(orderId, riderId)) !== "rider_full") return;
  }
  // Nobody is free. The sweeper will bring this order back.
  await pool.query("UPDATE orders SET next_dispatch_at = now() + make_interval(secs => $2) WHERE id = $1", [
    orderId, config.dispatchRetrySec,
  ]);
}

/**
 * Safety net, driven by Postgres. It retries orders that found no rider, and it recovers work
 * whose queue job was lost (crash between commit and enqueue, or Redis restarted empty).
 */
async function sweep() {
  const waiting = await pool.query(
    `UPDATE orders SET next_dispatch_at = now() + make_interval(secs => $1)
     WHERE id IN (
       SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= now()
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
       ORDER BY ready_at LIMIT 50 FOR UPDATE SKIP LOCKED)
     RETURNING id`,
    [config.dispatchRetrySec],
  );
  if (waiting.rows.length) await enqueueDispatch(waiting.rows.map((r) => r.id));

  const overdue = await pool.query(
    "SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < now() - interval '2 seconds' LIMIT 100",
  );
  for (const { id } of overdue.rows) await enqueueExpiry(id, 0);
}

export function startWorker() {
  const worker = new Worker<DispatchJob>(
    QUEUE_NAME,
    async (job) => {
      if ("orderId" in job.data) await dispatchOrder(job.data.orderId);
      else await expireOffer(job.data.offerId);
    },
    { connection: queueConnection, concurrency: 10 },
  );
  worker.on("error", (err) => console.error("worker error", err.message));
  worker.on("failed", (job, err) => console.error("job failed", job?.name, job?.data, err.message));

  let sweeping: Promise<unknown> | null = null;
  const every = (ms: number, fn: () => Promise<unknown>) =>
    setInterval(() => {
      sweeping ??= fn()
        .catch((err) => console.error("sweep failed", err.message))
        .finally(() => (sweeping = null));
    }, ms);
  const timers = [every(1000, sweep), every(30_000, pruneSilentRiders)];

  return {
    async stop() {
      timers.forEach(clearInterval);
      await sweeping;
      await worker.close();
    },
  };
}
