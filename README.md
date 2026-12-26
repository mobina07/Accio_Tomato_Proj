# Tomato Live

Backend for food order dispatch and live tracking: when food is ready, the nearest free rider gets the offer within about a second, no order can go to two riders, and customers watch the rider move with an ETA.

- **Live API:** _add your URL_ · **OpenAPI docs:** `/docs` · **Health:** `/health`
- **Stack:** Node 24 (TypeScript, no build step), Fastify, Postgres, Redis, BullMQ, Claude for support answers

## Run it

```bash
docker compose up -d        # Postgres and Redis
npm install
cp .env.example .env
npm run dev                 # app at http://localhost:3000, API docs at /docs
npm test                    # 38 tests, needs the two containers
npm run simulate            # 200 orders, 100 moving riders (server needs EVAL_MODE=true)
```

`npm run simulate -- --url https://your-app --orders 300 --riders 100 --seconds 120` runs the same check against a deployment.

## Demo screen

Open `/` to play customer, restaurant and riders on one page: order, mark the food ready, accept or decline as a rider, and watch the delivery on a map. It is one static file, `public/index.html`, that uses only the public API. It needs `EVAL_MODE=true`, because it creates its own test actors.

## Architecture

```
 customer / restaurant / rider / payment provider
        |  HTTP                              ^ SSE
        v                                    |
  +------------+   enqueue   +-------+   +---------+
  | Order API  |------------>| Queue |   | Gateway |
  +------------+             +---+---+   +----^----+
        |  rider pings           v            | pub/sub
        |                 +-------------+     |
        |                 |  Dispatch   |-----+
        v                 |   worker    |
  +-----------+           +------+------+
  |   Redis   |<--- nearest -----+
  | GEO, seen |                  | offers, rider load
  +-----------+                  v
                            Postgres (source of truth)
```

It is one deployable. `RUN_WORKER=false` turns an instance into API only, so the worker can be scaled separately.

| File | Responsibility |
|---|---|
| `db/schema.sql` | Tables and the constraints that make bad states impossible |
| `src/orders.ts` | State machine, idempotent creation |
| `src/payments.ts` | Webhook signature check and processing |
| `src/locations.ts` | Pings, nearest riders, offline detection |
| `src/dispatch.ts` | Queue worker, rider ranking, recovery sweep |
| `src/offers.ts` | Offer, accept, reject, expire: all rider load changes |
| `src/tracking.ts` | SSE gateway |
| `src/geo.ts` | Distance and ETA |
| `src/delay.ts`, `src/support.ts` | Delay classification and AI support |
| `src/actors.ts` | Rider, restaurant and eval routes |

## How the hard parts work

**No double assignment.** A partial unique index, `one_live_offer_per_order`, allows one `PENDING` or `ACCEPTED` offer per order. Workers also lock the order row first, so they take turns instead of hitting the index.

**Never over capacity.** The slot is reserved when the offer is made: `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`. Checking and incrementing is one atomic statement, backed by a `CHECK (load <= capacity)`.

**Late accept.** Accept only succeeds `WHERE status = 'PENDING' AND expires_at > clock_timestamp()`. A late rider gets `409 OFFER_EXPIRED`, even if the expiry job has not run yet.

**Lost jobs.** Postgres is the truth and the queue is only the fast path. A sweep each second finds READY orders without an offer and overdue offers, and enqueues them again.

**Location writes.** One ping is three Redis commands in one round trip and no Postgres write. Each rider has one entry that is overwritten. Trackers receive the ping through pub/sub.

**Mock payments.** `POST /api/payments/mock/:id/pay` plays the payment provider: it signs an event and sends it through the real webhook route. It exists only with `EVAL_MODE=true`.

## Rules worth knowing

| Topic | Behaviour |
|---|---|
| Payment | A valid webhook marks the order paid and moves PLACED to ACCEPTED. A restaurant sending ACCEPTED afterwards gets a harmless 200; before payment it gets `409 PAYMENT_REQUIRED`. |
| Cancellation | Customer: until READY. Restaurant: until PICKED_UP. A paid order becomes `REFUND_PENDING`. |
| Webhook errors | Forged, malformed or older than 5 minutes: 401. Repeated event id: 200 with `duplicate: true` and no effect. Wrong amount: 422. |
| Idempotency | Same key and body: 200 with the first order. Same key, different body: `409 IDEMPOTENCY_KEY_REUSED`. |
| Dispatch | 5 km radius, nearest first. A rider who missed or declined an order gets it again only after everyone else nearby. |
| Rider load | A pending offer counts towards capacity until it is accepted, declined or expires. |
| Prices | From the restaurant's menu. Only eval restaurants accept a `price` in the request. |
| Eval riders | Start offline and come online with their first ping. |

Errors always look like `{ "error": { "code", "message", "details?" } }`.

## Live tracking (SSE)

```bash
curl -N -H "Authorization: Bearer $TOKEN" $URL/api/orders/$ORDER_ID/track
```

Events are `snapshot` (at once), `status` and `location`. All carry the same JSON:

```json
{ "type": "location", "order_id": "...", "status": "PICKED_UP",
  "rider_location": { "lat": 12.98, "lng": 77.59 }, "eta_seconds": 540, "eta_minutes": 9, "at": "..." }
```

Browsers can use `new EventSource(url + "?token=" + token)`. The stream closes after DELIVERED or CANCELLED.

ETA adds up the remaining stages: cooking, rider to restaurant, handover, restaurant to customer. It uses straight-line distance x 1.3 at 20 km/h. It does not know about traffic or a batched rider's other stop.

## AI support

`POST /api/support/ask` with `{ "question", "order_id?" }`. Claude can only use three read-only tools, which apply the same access rules as the API. Its answer is used only if it looked the order up and its status matches the database. Otherwise, or with no `ANTHROPIC_API_KEY`, a template answers from the same data; `source` tells you which. `status`, `eta_minutes` and `delay` in the response always come from the database.

Ops: `GET /api/ops/delays` (admin) classifies active orders as `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `RIDERS_NOT_ACCEPTING`, `RIDER_OFFLINE`, `RIDER_LATE_TO_PICKUP`, `SLOW_TRANSIT` or `PAYMENT_PENDING`.

## Bonus features

- **Batching:** a rider already collecting from the same restaurant, with a drop-off within 2 km, is preferred if they are at most 0.5 km farther than the nearest rider.
- **Rate limiting:** 300 requests per 10 seconds per user, 10 logins per minute per email, shared through Redis.

## Deploy

`render.yaml` creates the web service, Postgres and Redis. In Render choose **New > Blueprint** and pick this repo.

It uses free plans by default. They are fine for trying the API, but too slow for a load test; `render.yaml` names the plans to use for that. This is `scripts/simulate.ts` with 100 riders and 150 orders in 60 seconds (the pace of 300 orders in 2 minutes), run in Docker with CPU limits on one laptop:

| App CPU | Postgres CPU | Delivered | READY to accepted, p50 / p95 | API latency p95 |
|---|---|---|---|---|
| 0.5 | 0.5 | 150 / 150 | 0.7 s / 1.1 s | 74 ms |
| 0.5 | 0.1 | did not finish in 95 s | | |
| 0.2 | not limited | 150 / 150 | 8.6 s / 11.8 s | 1.6 s |
| 0.1 | not limited | did not finish in 95 s | | |

Finished runs had zero double assignments and no rider above capacity. The simulator's riders poll once a second, which is part of the time to accept.

Any host with Docker, Postgres and Redis works. Set the variables from `.env.example`. Redis must use the `noeviction` policy.
