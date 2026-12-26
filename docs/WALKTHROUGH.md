# Walkthrough guide

Study notes for the 20-minute code walkthrough. Read each answer with the file open.

## Read the code in this order

1. `db/schema.sql`: the two constraints, `rider_never_over_capacity` and `one_live_offer_per_order`, are the core of the design.
2. `src/orders.ts`: the `TRANSITIONS` table, then `changeStatus`, then `createOrder`.
3. `src/payments.ts`: `verifySignature`, then `applyPayment`.
4. `src/queue.ts`, `src/dispatch.ts`, `src/offers.ts`: follow one order from `enqueueDispatch` to `acceptOffer`.
5. `src/locations.ts`, `src/tracking.ts`, `src/geo.ts`.
6. `src/delay.ts`, `src/support.ts`.

## One order, start to finish

1. `POST /api/orders` inserts a row as PLACED.
2. The mock provider (`mockProviderRoutes`) signs an event and sends it to our webhook route, which verifies it. In one transaction we store the event id, mark the order PAID and move it to ACCEPTED.
3. The restaurant sends READY. We commit, add a `dispatch` job, and return. The request never looks for riders.
4. The worker asks Redis for online riders within 5 km and ranks them. `tryOffer` locks the order, takes a slot on the rider, and inserts the offer. It also schedules an `expire` job for 30 seconds later.
5. The rider accepts. The offer becomes ACCEPTED and the order gets its `rider_id`.
6. PICKED_UP, then DELIVERED. The slot is given back and waiting orders are tried again.

## The three questions they said they will ask

**How do you prevent double assignment?**
Three layers. `SELECT ... FOR UPDATE` on the order makes workers take turns. After getting the lock, `tryOffer` checks again that nobody else made an offer. And the partial unique index means Postgres would refuse a second live offer even if my code had a bug. For capacity, `UPDATE ... SET load = load + 1 WHERE load < capacity` checks and increments in one statement, so two workers cannot both take the last slot.

**What happens when a rider accepts after the timeout?**
They get `409 OFFER_EXPIRED`. The accept statement requires `status = 'PENDING' AND expires_at > clock_timestamp()`, so the database clock decides, not whether the expiry job has run. If accept and expiry happen together, both need the order's row lock. One goes first and the other finds the offer is no longer pending.

**How do location writes scale?**
A ping overwrites one entry in a Redis GEO set and one in a sorted set, then publishes. No Postgres. Memory depends on the number of riders, not pings. As a rough guide, 10,000 riders every 5 seconds is 2,000 pings per second, about 6,000 simple Redis commands. Beyond one Redis, I would split the keys by city, because dispatch never searches across cities.

## Likely follow-ups

**Why reserve capacity at offer time, not at accept?** Otherwise one rider with one free slot could be shown five offers and four accepts would fail. The cost: a rider who ignores an offer holds that slot for up to 30 seconds.

**Why `clock_timestamp()` and not `now()`?** `now()` is when the transaction started. If accept waited for a lock, `now()` could be before the deadline while the real time is after it.

**Can this deadlock?** Every transaction locks in the same sequence: order, offer, then one rider. `dispatchOrder` tries each rider in a separate transaction, so it never holds two rider rows.

**What if the process dies after commit but before enqueue?** `sweep()` finds READY orders with no offer every second and enqueues them. There is a test for this.

**What if Redis loses everything?** Orders and offers are in Postgres. The sweeper rebuilds the jobs, and riders come back with their next ping within 5 seconds.

**Why does running a job twice not matter?** `dispatchOrder` does nothing if the order is no longer READY or already has an offer. `expireOffer` does nothing unless the offer is still pending.

**How are replayed webhooks stopped?** The timestamp is part of the signed text, so old captures fail after 5 minutes. Within 5 minutes, the event id is a primary key, so the second copy changes nothing. We answer 200 to that copy because providers resend until they get a 2xx.

**Why check the raw body?** Parsing and re-serialising JSON can change spaces or key order, and the HMAC covers exact bytes.

**Why `timingSafeEqual`?** A normal compare stops at the first wrong byte, and that timing can leak how much of a guess was right.

**How does idempotent creation survive two parallel requests?** Both may miss the first lookup, but `UNIQUE (customer_id, idempotency_key)` lets one insert win. The loser reads and returns the winner's order.

**Why SSE and not WebSocket?** Tracking only goes from server to customer. SSE is plain HTTP and browsers reconnect by themselves. On reconnect we send a fresh snapshot, so there is nothing to replay.

**How does it work with several instances?** A ping may reach instance A while the customer is connected to B. Both share Redis pub/sub, so B hears it.

**How do you stop the AI inventing a status?** It gets data only from tools. In its final JSON it must state the status, and `isGrounded` compares that with the tool result. It also rejects text claiming "delivered" or "cancelled" when that is false. If anything fails, a template answers. This check does not verify every word: a wrong detail that is not a status could get through, which is why the response also carries the raw facts.

## Limits to be honest about

- The ETA uses straight-line distance and a fixed speed. It does not include the other stop of a batched rider.
- An assigned rider who goes offline is flagged to ops as `RIDER_OFFLINE`, but the order is not reassigned automatically.
- `REFUND_PENDING` is only a marker. No refund is sent.
- Location history is not stored.
- `trustProxy` trusts the forwarded IP, so per-IP limits rely on the hosting proxy.

## Practise by changing something

- Give riders 45 seconds: which setting, and which two places use it?
- Let customers cancel at READY: which single line changes?
- Delete the `FOR UPDATE` in `tryOffer` and run the tests. What still protects the order?
