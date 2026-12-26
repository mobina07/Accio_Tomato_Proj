/**
 * Everything that changes offers and rider load.
 *
 * Every transaction here takes locks in the same sequence: order row, offer row, one rider row.
 * A fixed sequence means two transactions can never wait on each other in a circle (deadlock).
 */
import type pg from "pg";
import { config } from "./config.ts";
import { isUuid, pool, tx } from "./db.ts";
import { conflict, notFound } from "./errors.ts";
import { publishOrderChanged } from "./tracking.ts";
import { enqueueDispatch, enqueueExpiry, wakeWaitingOrders } from "./queue.ts";

/** Ends the order's live offer, if any, and gives the rider that slot back. */
export async function closeLiveOffer(c: pg.PoolClient, orderId: string, status: "CANCELLED" | "COMPLETED") {
  await c.query(
    `WITH closed AS (
       UPDATE offers SET status = $2 WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id
     )
     UPDATE riders SET load = load - 1 FROM closed WHERE riders.id = closed.rider_id`,
    [orderId, status],
  );
}

/** Tries to offer one order to one rider. The rider's slot is reserved in the same transaction. */
export async function tryOffer(orderId: string, riderId: string): Promise<"offered" | "rider_full" | "order_taken"> {
  const result = await tx(async (c) => {
    // Lock the order: parallel workers on the same order go one at a time from here.
    const { rows } = await c.query("SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    if (!rows[0] || rows[0].status !== "READY" || rows[0].rider_id) return "order_taken";
    const live = await c.query("SELECT 1 FROM offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED')", [orderId]);
    if (live.rowCount) return "order_taken";

    // Check and increment in one statement, so parallel workers cannot both take the last slot.
    const slot = await c.query("UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity", [riderId]);
    if (!slot.rowCount) return "rider_full";

    const offer = await c.query(
      `INSERT INTO offers (order_id, rider_id, expires_at)
       VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
      [orderId, riderId, config.offerTtlSec],
    );
    return { offerId: offer.rows[0].id as string };
  });
  if (typeof result === "string") return result;
  await enqueueExpiry(result.offerId); // if we crash before this line, the sweeper expires the offer
  return "offered";
}

async function findOffer(riderId: string, offerId: string) {
  const { rows } = isUuid(offerId)
    ? await pool.query("SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2", [offerId, riderId])
    : { rows: [] };
  if (!rows[0]) throw notFound("Offer");
  return rows[0].order_id as string;
}

export async function acceptOffer(riderId: string, offerId: string) {
  const orderId = await findOffer(riderId, offerId);
  await tx(async (c) => {
    await c.query("SELECT 1 FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    // clock_timestamp() is the real time now. now() would be the time the transaction began,
    // which could be before expiry if we had to wait for the lock.
    const won = await c.query(
      `UPDATE offers SET status = 'ACCEPTED'
       WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
      [offerId],
    );
    if (!won.rowCount) {
      const { rows } = await c.query("SELECT status FROM offers WHERE id = $1", [offerId]);
      if (rows[0].status === "ACCEPTED") return; // the rider's app retried: same answer again
      const status = rows[0].status === "PENDING" ? "EXPIRED" : rows[0].status;
      throw conflict(`OFFER_${status}`, `This offer is ${status.toLowerCase()} and can no longer be accepted`);
    }
    await c.query("UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp() WHERE id = $1", [orderId, riderId]);
  });
  await publishOrderChanged(orderId);
  return { offer_id: offerId, order_id: orderId, rider_id: riderId, status: "ACCEPTED" };
}

/** Shared by reject and expire: closes a pending offer and sends the order to the next rider. */
async function giveUpOffer(offerId: string, orderId: string, to: "REJECTED" | "EXPIRED") {
  const closed = await tx(async (c) => {
    await c.query("SELECT 1 FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    const { rows } = await c.query(
      `UPDATE offers SET status = $2 WHERE id = $1 AND status = 'PENDING'
         AND ($2 = 'REJECTED' OR expires_at <= clock_timestamp()) RETURNING rider_id`,
      [offerId, to],
    );
    if (!rows[0]) return false;
    await c.query("UPDATE riders SET load = load - 1 WHERE id = $1", [rows[0].rider_id]);
    return true;
  });
  if (closed) {
    await enqueueDispatch([orderId]);
    await wakeWaitingOrders();
  }
  return closed;
}

export async function rejectOffer(riderId: string, offerId: string) {
  const orderId = await findOffer(riderId, offerId);
  if (!(await giveUpOffer(offerId, orderId, "REJECTED"))) {
    throw conflict("OFFER_CLOSED", "This offer is no longer pending");
  }
  return { offer_id: offerId, order_id: orderId, status: "REJECTED" };
}

/** Runs from the queue. Does nothing if the rider accepted in time. */
export async function expireOffer(offerId: string) {
  const { rows } = await pool.query(
    `SELECT order_id, status, extract(epoch FROM expires_at - clock_timestamp()) * 1000 AS ms_left
     FROM offers WHERE id = $1`,
    [offerId],
  );
  const offer = rows[0];
  if (!offer || offer.status !== "PENDING") return;
  // The queue's clock ran slightly ahead of the database's. The database decides.
  if (offer.ms_left > 0) return void (await enqueueExpiry(offerId, Math.ceil(Number(offer.ms_left)) + 20));
  await giveUpOffer(offerId, offer.order_id, "EXPIRED");
}

export async function pendingOffers(riderId: string) {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
    [riderId],
  );
  return rows;
}
