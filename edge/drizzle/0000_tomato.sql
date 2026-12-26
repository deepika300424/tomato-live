CREATE TABLE actors (
  id TEXT PRIMARY KEY, role TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10),
  seen INTEGER, x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL
);
--> statement-breakpoint
CREATE INDEX online ON actors(role,lat,seen);
--> statement-breakpoint
CREATE TABLE orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES actors(id),
  restaurant_id TEXT NOT NULL REFERENCES actors(id),
  rider_id TEXT REFERENCES actors(id), held_by TEXT REFERENCES actors(id),
  status TEXT NOT NULL, total INTEGER NOT NULL CHECK(total>0), items TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, paid_at INTEGER,
  event_id TEXT UNIQUE, idem TEXT NOT NULL, fingerprint TEXT NOT NULL,
  offer_id TEXT UNIQUE, expires INTEGER, due INTEGER, attempts TEXT NOT NULL DEFAULT '[]',
  events TEXT NOT NULL DEFAULT '[]',
  UNIQUE(customer_id,idem),
  CHECK(status IN ('PLACED','CANCELLED') OR paid_at IS NOT NULL),
  CHECK(status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  CHECK(rider_id IS NULL OR status IN ('CANCELLED','DELIVERED') OR held_by=rider_id)
);
--> statement-breakpoint
CREATE INDEX next_job ON orders(due) WHERE due IS NOT NULL;
--> statement-breakpoint
CREATE INDEX holds ON orders(held_by,expires);
--> statement-breakpoint
CREATE INDEX route ON orders(rider_id,status);
--> statement-breakpoint
CREATE INDEX customer ON orders(customer_id,created_at DESC);
--> statement-breakpoint
CREATE INDEX ops ON orders(updated_at,id) WHERE status IN ('PLACED','ACCEPTED','READY','PICKED_UP');
