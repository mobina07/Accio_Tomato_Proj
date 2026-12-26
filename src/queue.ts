import { Queue } from "bullmq";
import { config } from "./config.ts";
import { pool } from "./db.ts";

export const QUEUE_NAME = "dispatch";
export const queueConnection = { url: config.redisUrl, maxRetriesPerRequest: null };

export type DispatchJob = { orderId: string } | { offerId: string };

export const queue = new Queue(QUEUE_NAME, {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 200 },
    removeOnComplete: true,
    removeOnFail: 500,
  },
});
queue.on("error", (err) => console.error("queue error", err.message));

/** "Find a rider for this order." Safe to enqueue twice: the job checks the order first. */
export const enqueueDispatch = (orderIds: string[]) =>
  queue.addBulk(orderIds.map((orderId) => ({ name: "dispatch", data: { orderId } })));

/** "This offer's time is up." Runs once the 30 seconds have passed. */
export const enqueueExpiry = (offerId: string, delayMs = config.offerTtlSec * 1000 + 50) =>
  queue.add("expire", { offerId }, { delay: delayMs });

/** A rider just gained room, so give the longest-waiting orders another try right away. */
export async function wakeWaitingOrders() {
  const { rows } = await pool.query(
    `SELECT id FROM orders o WHERE status = 'READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
     ORDER BY ready_at LIMIT 3`,
  );
  if (rows.length) await enqueueDispatch(rows.map((r) => r.id));
}
