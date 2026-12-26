-- Runs at every boot, so every statement must be safe to repeat.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,          -- customer home or restaurant address
  lng           double precision,
  is_eval       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- load = number of live offers (PENDING or ACCEPTED) held by the rider.
-- The CHECK is the last line of defence: Postgres itself refuses to overload a rider.
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity int NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  load     int NOT NULL DEFAULT 0,
  CONSTRAINT rider_never_over_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL,
  price_cents   int  NOT NULL CHECK (price_cents > 0)
);
CREATE INDEX IF NOT EXISTS menu_items_restaurant ON menu_items (restaurant_id);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES users(id),
  rider_id         uuid REFERENCES riders(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING'
                   CHECK (payment_status IN ('PENDING','PAID','REFUND_PENDING')),
  items            jsonb NOT NULL,
  total_cents      int NOT NULL CHECK (total_cents > 0),
  drop_lat         double precision NOT NULL,
  drop_lng         double precision NOT NULL,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  next_dispatch_at timestamptz,            -- when the sweeper may retry dispatch
  promised_at      timestamptz,            -- delivery promise, set on payment
  placed_at        timestamptz NOT NULL DEFAULT now(),
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  UNIQUE (customer_id, idempotency_key)    -- a retried POST can never create a second order
);
CREATE INDEX IF NOT EXISTS orders_waiting_for_rider ON orders (next_dispatch_at)
  WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_by_rider ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_active ON orders (placed_at) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id   uuid NOT NULL REFERENCES riders(id),
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','CANCELLED','COMPLETED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- At most one live offer per order, so an order can never be with two riders.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id)
  WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_pending_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_pending_expiry ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id);

-- Audit trail of every status change.
CREATE TABLE IF NOT EXISTS order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status text,
  to_status   text NOT NULL,
  actor       text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);

-- Primary key on the provider's event id makes webhook processing idempotent.
CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  received_at timestamptz NOT NULL DEFAULT now()
);
