# Tomato Live architecture

The [live evaluation API](https://tomato-live-dispatch.prajwal-chau-4460.chatgpt.site) runs on a public Cloudflare Worker with D1. The Docker build remains runnable independently. Both expose the same REST and SSE contract, share [order rules](src/domain.js), [input schemas](src/schemas.js), route planning and support classification, and use database-side assignment guards.

## Hosted Worker and D1

```mermaid
flowchart LR
  Client[Customer, restaurant or rider] -->|HTTPS| API[Worker API]
  API -->|Commit READY with due time| DB[(D1)]
  API -.->|waitUntil| W[Background dispatcher]
  W -->|Read due orders and reserve slots| DB
  DB -->|History and current positions| Stream[SSE reader]
  Stream -->|Updates| Client
```

The [hosted schema](edge/drizzle/0000_tomato.sql) stores actors and orders. Each rider ping updates one indexed actor row with coordinates, a unit vector and a receipt timestamp. After limiting candidates by latitude, the [dispatcher](edge/dispatch.js) orders them by the dot product of their unit vectors with the restaurant vector. This ranks points by great-circle distance, including across the date line.

An order carries its own queue and payment fields. Unique constraints cover the customer and idempotency key pair, payment event ID and current offer ID. The READY write sets an indexed `due` timestamp. A background task consumes due work in small batches. A conditional SQL update chooses an eligible rider, counts active and unexpired reservations and writes `held_by`, `offer_id`, expiry and the next check together. Concurrent workers recheck the order state and due timestamp inside the write. Acceptance verifies the owner, current offer, database time and last ping, sets `rider_id` and clears the timer. Terminal transitions release `held_by`.

Requests wake the dispatcher through `waitUntil`. There is no dedicated process during idle periods. If a deadline passes without activity, the database clock still rejects late accepts, and the next rider ping, offer poll or relevant order activity wakes the queue. Normal rider pings arrive every five seconds. Client rate counters are local to one Worker isolate.

The [SSE handler](edge/tracking.js) reads current state and a short per-order lifecycle log from D1. This lets clients on different Worker instances observe rapid transitions, with the latest stored rider position. Reconnect after 40 reads for a continuing delivery. The stream ends on delivery, cancellation or token expiry. D1 capacity and provider availability limit this deployment. The local load measurements in the README cover the Docker and native design.

## Docker and native architecture

A single Node.js process serves the HTTP API and server-sent events (SSE). A separate worker thread owns dispatch. Both use a SQLite database on persistent local storage. The worker and API each open their own connection.

## Request and event flow

```mermaid
flowchart LR
  C[Customer] -->|Create, read, ask| API[Fastify API]
  R[Restaurant] -->|Accept or mark ready| API
  D[Rider] -->|Ping, poll, accept, deliver| API
  P[Mock provider] -->|Signed raw body| API
  A[Admin] -->|Delay report| API
  subgraph Tomato
    API -->|Orders, payments, locations| DB[(SQLite in WAL mode)]
    API -->|Commit READY and a due job| DB
    DB -->|Due jobs and rider positions| W[Dispatch worker]
    W -->|Reserve capacity and schedule deadline| DB
    API -->|After commit| S[SSE gateway]
    DB -->|Order and route snapshot| S
    API --> T[Support tools]
    T -->|Authorized reads| DB
  end
  S -->|Status, position and ETA| C
```

The API validates request schemas, authenticates JWTs and checks the actor's current role and resource ownership. The webhook authenticates the raw payment bytes with HMAC-SHA256. The optional evaluation endpoint provisions test actors and never issues admin tokens.

## Docker data model

The [SQL schema](src/schema.sql) defines all tables, indexes and triggers. IDs exposed to clients are strings. The spatial index uses an internal integer key. Times are Unix milliseconds unless a webhook signature explicitly uses seconds.

| Table | Important fields | Relationship and lifetime |
|---|---|---|
| `actors` | `pk`, unique `id`, role, capacity, lat, lng, seen | Customer and restaurant coordinates provide defaults. A rider's latest ping replaces its previous position. |
| `geo` | `pk`, south, north, west, east | R*Tree virtual table. An update trigger maintains one point per rider who has pinged. |
| `orders` | `id`, customer_id, restaurant_id, rider_id, status, items, total, paid_at, idem, fingerprint | A customer and restaurant are required. A rider is optional until pickup. The customer and idempotency key form a unique pair. |
| `payments` | event `id`, unique order_id, amount, received_at | At most one successful payment per order. Both duplicate event IDs and repeated payments are rejected. |
| `jobs` | `order_id`, due | At most one durable timer per order. The due index supports polling. Assignment and cancellation remove the job. |
| `offers` | `id`, order_id, rider_id, state, expires | An order can have many attempts. A partial unique index limits it to one PENDING or ACTIVE offer. |

### Order and payment lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: Paid, restaurant confirms
  ACCEPTED --> READY: Restaurant finishes preparation
  READY --> PICKED_UP: Assigned rider collects food
  PICKED_UP --> DELIVERED: Assigned rider completes delivery
  PLACED --> CANCELLED: Customer or restaurant
  ACCEPTED --> CANCELLED: Restaurant
  READY --> CANCELLED: Restaurant
  CANCELLED --> [*]
  DELIVERED --> [*]
```

[Order creation](src/orders.js) normalizes the line items, monetary amount and destination into a fingerprint. A retry by the same customer with the same key and fingerprint returns the existing order. Different input under that key returns 409.

The payment handler checks the timestamp and signature before decoding the webhook JSON. It validates the event type, order and exact integer amount. The event insert and paid timestamp commit together. A successful payment leaves the order PLACED until the restaurant accepts. The assigned rider is recorded separately from the order status, so accepting an offer leaves the order READY until pickup. Admin overrides still follow the state and payment guards.

## Dispatch and race safety

1. **Queue the work.** The READY transition writes the order and job in one transaction. The HTTP handler returns without searching the rider index. The [worker](src/worker.js) checks for due work every 75 ms when idle.
2. **Choose a candidate.** The [dispatch transaction](src/dispatch.js) acquires the SQLite writer lock with `BEGIN IMMEDIATE`, then reads the clock and rechecks the due job and order. [Spatial search](src/geo.js) filters a bounding box, discards stale or full riders and computes exact Haversine distances. The radius is 5 km, rising to 8 km when at least 20 orders are waiting without pending offers. Untried riders take priority by distance. After all have been tried, the oldest attempt takes priority. A miss retries after one second.
3. **Hold capacity.** Inserting a PENDING offer occupies one slot. The database rejects a second live offer for the same order and a new hold beyond the rider's capacity. The offer and the timer commit together.
4. **Accept or expire.** Acceptance uses a separate writer transaction. It verifies the rider, freshness, order state and strict `expires > now` condition after acquiring the lock. It converts PENDING to ACTIVE, sets the rider once and deletes the job. Repeated and late accepts return 409 even before the timeout worker runs. A different rider cannot use the offer.
5. **Release capacity.** Delivery and cancellation close the live offer atomically. Silence after assignment clears the live ETA and preserves the assignment to avoid a second pickup.

For example, a rider last seen 59 seconds ago can receive an offer now. The worker schedules a freshness check one second later. A new ping keeps the offer valid only until the original 30-second deadline. Continued silence expires the hold and allows a different rider to receive the order.

If the process stops, SQLite recovers committed work on the same volume. A job remains durable until the associated assignment or cancellation commits. An unexpected worker exit closes the API so the service supervisor can restart it. A busy database returns a retryable 503 after the lock wait expires.

## Locations, tracking and ETA

At five-second intervals, 100 riders produce about 20 writes per second. Each update touches the latest position and its spatial entry. Storage for locations grows with the number of riders. The freshness predicate uses the server's receipt time, so a rider is excluded at 60 seconds without waiting for a cleanup task.

The [tracking gateway](src/tracking.js) authorizes the customer or admin before opening a stream. It sends an immediate snapshot, publishes after relevant commits and refreshes every ten seconds. The rider's other active orders receive a new ETA when a stop changes. Slow readers have bounded queued data. Reconnecting clients receive current state. Terminal snapshots omit the location and end the stream.

A combined route visits remaining pickups and then deliveries, choosing the nearest next stop within each group. Each leg uses straight-line distance multiplied by 1.3, a travel speed of 6 m/s and handling time of 90 seconds per pickup or 30 per delivery. An unassigned or offline rider yields a null ETA. Delivered orders return zero.

## Grounded support

The [support module](src/support.js) uses a local multinomial Naive Bayes classifier for tracking and delay questions. The executed tools are `getOrder` for an authorized record, `getTracking` for the current snapshot and `classifyDelay` for an observed stage or blocker. The response records the tool calls. The admin report uses the same classification logic. The model never generates order state. There is no traffic feed or promised delivery deadline.

## Trade-offs and verification

| Decision | Benefit | Limit and next step |
|---|---|---|
| SQLite WAL and one local disk | Atomic order, timer and capacity changes with simple deployment | Writes serialize. To scale across hosts, move transactional state to a shared database and use row-level locking. |
| Durable timer table | No gap between marking READY and enqueueing dispatch | Polling adds latency. Monitor overdue jobs and archive expired attempts as history grows. |
| In-process SSE and rate limits | Low overhead within one API process | Multiple API replicas would require shared event delivery and counters. Reconnects recover current state only. |
| Simple route and ETA | Deterministic, inexpensive updates for small batches | Greedy routing can cause detours. Road routing and historical travel times could improve estimates. |
| Mock checkout and public evaluation identities | Reproducible provider and role tests | Real transactions require trusted menu prices, private provider credentials, refund handling and production identity management. |

[Verification commands](README.md#verification) cover concurrent acceptance, worker races, crash recovery across database reopen, delayed offers, duplicate payments and 300 complete delivery streams. The [paced simulator](scripts/simulate.js) measures an accelerated two-minute workload. It does not establish full-day throughput or hosting availability.
