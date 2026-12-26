/** Rule-based delay analysis. Used by AI support and by ops, so both tell the same story. */
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { etaMinutes, PREP_MIN, travelMin } from "./geo.ts";
import { getPosition } from "./locations.ts";
import { etaInput } from "./orders.ts";

export type DelayReason = { code: string; detail: string };

export async function analyseDelay(o: any, now = Date.now()) {
  const minutes = (from: Date | null, to: Date | null) => (from ? ((to?.getTime() ?? now) - from.getTime()) / 60000 : 0);
  const position = o.rider_id ? await getPosition(o.rider_id) : null;
  const { rows: [offers] } = await pool.query(
    `SELECT count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
            count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected FROM offers WHERE order_id = $1`,
    [o.id],
  );
  const reasons: DelayReason[] = [];
  const add = (code: string, detail: string) => reasons.push({ code, detail });
  const finished = o.status === "DELIVERED" || o.status === "CANCELLED";

  if (o.status === "CANCELLED") add("CANCELLED", "The order was cancelled.");
  if (o.status === "PLACED") add("PAYMENT_PENDING", "Payment has not been confirmed yet, so the restaurant has not started.");

  const prep = minutes(o.accepted_at, o.ready_at ?? o.cancelled_at);
  if (prep > PREP_MIN) add("KITCHEN_DELAY", `The kitchen has taken ${Math.round(prep)} minutes; ${PREP_MIN} is normal.`);

  const search = minutes(o.ready_at, o.assigned_at ?? o.cancelled_at);
  if (o.ready_at && search > 1) {
    const missed = offers.expired + offers.rejected;
    if (missed) add("RIDERS_NOT_ACCEPTING", `${missed} rider offer(s) were declined or timed out.`);
    else add("NO_RIDER_AVAILABLE", `It took ${Math.round(search)} minute(s) with no free rider nearby.`);
  }
  if (o.rider_id && !finished && !position?.online) {
    add("RIDER_OFFLINE", `The rider's phone has sent no location for over ${config.riderOfflineSec} seconds.`);
  }
  const toRestaurant = minutes(o.assigned_at, o.picked_up_at ?? o.cancelled_at);
  if (o.assigned_at && toRestaurant > 10) add("RIDER_LATE_TO_PICKUP", `The rider took ${Math.round(toRestaurant)} minutes to collect the food.`);

  const expected = travelMin({ lat: o.rest_lat, lng: o.rest_lng }, { lat: o.drop_lat, lng: o.drop_lng });
  const riding = minutes(o.picked_up_at, o.delivered_at);
  if (o.picked_up_at && riding > expected * 1.5 + 3) {
    add("SLOW_TRANSIT", `The rider has been on the road ${Math.round(riding)} minutes; about ${Math.ceil(expected)} was expected.`);
  }

  const eta = etaMinutes(etaInput(o), position, now);
  const arrival = o.status === "DELIVERED" ? o.delivered_at.getTime() : eta === null ? null : now + eta * 60000;
  const isLate = !!o.promised_at && arrival !== null && arrival > o.promised_at.getTime();
  return {
    is_late: isLate,
    late_by_minutes: isLate ? Math.ceil((arrival! - o.promised_at.getTime()) / 60000) : 0,
    primary_reason: reasons[0]?.code ?? (isLate ? "UNKNOWN" : "ON_TIME"),
    reasons,
  };
}
