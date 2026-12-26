CREATE TABLE IF NOT EXISTS actors (
  pk INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
  lat REAL NOT NULL, lng REAL NOT NULL, seen INTEGER,
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10)
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS geo USING rtree(pk, south, north, west, east);
CREATE TRIGGER IF NOT EXISTS ping AFTER UPDATE OF seen ON actors WHEN NEW.role='rider'
BEGIN
  INSERT OR REPLACE INTO geo VALUES(NEW.pk, NEW.lat, NEW.lat, NEW.lng, NEW.lng);
END;

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES actors(id),
  restaurant_id TEXT NOT NULL REFERENCES actors(id),
  rider_id TEXT REFERENCES actors(id),
  status TEXT NOT NULL CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  total INTEGER NOT NULL CHECK(total>0), items TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, paid_at INTEGER,
  idem TEXT NOT NULL, fingerprint TEXT NOT NULL,
  UNIQUE(customer_id, idem),
  CHECK(status IN ('PLACED','CANCELLED') OR paid_at IS NOT NULL),
  CHECK(status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
) STRICT;
CREATE INDEX IF NOT EXISTS rider_work ON orders(rider_id,status);
CREATE INDEX IF NOT EXISTS customer_orders ON orders(customer_id,created_at DESC);
CREATE INDEX IF NOT EXISTS open_order_age ON orders(updated_at,id)
  WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP');
CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY, order_id TEXT UNIQUE NOT NULL REFERENCES orders(id),
  amount INTEGER NOT NULL, received_at INTEGER NOT NULL
) STRICT;

-- One durable timer per waiting order, including the offer deadline.
CREATE TABLE IF NOT EXISTS jobs (
  order_id TEXT PRIMARY KEY REFERENCES orders(id), due INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS wake ON jobs(due);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES actors(id), expires INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('PENDING','ACTIVE','EXPIRED','CLOSED'))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id)
  WHERE state IN ('PENDING','ACTIVE');
CREATE INDEX IF NOT EXISTS holds ON offers(rider_id,state,expires);
CREATE INDEX IF NOT EXISTS attempts ON offers(order_id,rider_id,expires);

-- A pending offer already occupies a slot. Accepting merely converts the hold.
CREATE TRIGGER IF NOT EXISTS limit_slots BEFORE INSERT ON offers
WHEN (SELECT count(*) FROM offers WHERE rider_id=NEW.rider_id
      AND state IN ('PENDING','ACTIVE')) >= (SELECT capacity FROM actors WHERE id=NEW.rider_id)
BEGIN
  SELECT RAISE(ABORT,'rider capacity exceeded');
END;
CREATE TRIGGER IF NOT EXISTS assignment BEFORE UPDATE OF rider_id ON orders
WHEN OLD.rider_id IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM offers WHERE order_id=NEW.id AND rider_id=NEW.rider_id AND state='ACTIVE'
)
BEGIN
  SELECT RAISE(ABORT,'invalid assignment');
END;
