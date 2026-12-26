# Tomato Live

A backend for paid food orders, nearby rider dispatch and live delivery tracking. One Node.js service runs Fastify, an independent dispatch worker thread and an SSE gateway. SQLite stores orders, the durable dispatch queue and the latest rider positions on one local volume.

## Run locally

Use Docker Compose or Node.js 22.18+ with the built-in SQLite module. The following setup is for a fresh checkout. Keep your existing `.env` if one is already configured.

```sh
cp .env.example .env
printf 'JWT_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
docker compose up --build -d --wait
docker compose exec api npm run demo
```

The demo creates three identities and a real test order on the running evaluation server. It subscribes to SSE, signs the payment, advances the order, accepts the offer, moves the rider and asks support before marking the order delivered. Use an idle server so the demo rider gets its own offer.

- [Swagger UI](http://127.0.0.1:3107/docs) and [OpenAPI JSON](http://127.0.0.1:3107/docs/json)
- [Health](http://127.0.0.1:3107/health) returns 200 once the worker starts.
- `docker compose logs -f api` follows requests. `docker compose down` stops the service and preserves the named data volume.

For a native checkout, use the same environment setup and stop Compose first.

```sh
npm ci
npm start
# In another terminal
npm run demo
```

Node 22 prints an experimental warning for `node:sqlite`. Native runs use `./data/tomato.db`. The container uses `/data/tomato.db`.

## API walkthrough

All protected calls use `Authorization: Bearer <token>`. Send JSON with `Content-Type: application/json`. Monetary amounts are positive integer minor units. Timestamps are Unix milliseconds except the webhook signature timestamp. Errors have a common shape.

```json
{"error":{"code":"PAYMENT_REQUIRED","message":"Awaiting payment"}}
```

### Identities and coordinates

With `ENABLE_EVAL=true`, call `POST /api/eval/actors` without a token.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}
```

Each array in the response contains objects with `id` and a 24-hour JWT `token`. Riders also have `capacity`. The first restaurant is at the reference point. Customers default to about 1.1 km away. Riders start offline until they ping. Coordinates are numeric decimal degrees.

For non-evaluation use, a trusted operator can provision any of the four roles. This command uses the server's database and JWT secret. Keep its output private.

```sh
docker compose exec api npm run provision -- admin 12.97 77.59
# Native equivalent for a capacity-two rider
npm run provision -- rider 12.97 77.59 2
```

### Create and pay

1. Send `POST /api/riders/:id/location` as the rider with `{"lat":12.971,"lng":77.59}`. Repeat every five seconds.
2. Send `POST /api/orders` as the customer with a unique `Idempotency-Key` header. The customer identity comes from the JWT. The simplest body is `{"restaurant_id":"<id>","total":15900}`. For an itemized order, use the following format.

```json
{
  "restaurant_id": "<id>",
  "delivery_location": {"lat":12.98,"lng":77.60},
  "items": [{"name":"Lunch","quantity":1,"price":15900}]
}
```

The response includes `id`, `status`, `total`, `paid`, `rider_id`, `rider_location`, `rider_online` and `eta_seconds`. Creation returns 201. Reusing the key and equivalent input for the same customer returns the same order with 200. A changed payload returns 409. An explicit total must equal the sum of line items when present. This mock checkout accepts supplied prices. A real checkout would resolve prices from a trusted menu.

3. Send the provider event without JWT to `POST /api/payments/webhook`.

```json
{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<id>","amount":15900}}
```

`X-Signature: t=<seconds>,v1=<hex>` uses HMAC-SHA256 with the configured secret over the decimal timestamp, a literal dot and the exact request bytes. Whitespace matters. [The demo](scripts/demo.js) includes a working signer. The evaluation secret is `whsec_aiopen_r2_test`. The server checks the five-minute window and compares signatures in constant time. Bad signatures return 401. Incorrect amounts return 422. Duplicate event IDs or repeat payments for an order return 409 with no further effects. Payment marks the order paid. Restaurant acceptance is a separate action.

### Fulfill and track

Use `POST /api/orders/:id/status` with a body such as `{"status":"READY"}`. A customer can read its own order, a restaurant can read its own tickets and a rider can read assigned orders. Admins can read and advance any order subject to the same state and payment guards.

| From | To | Authorized actor |
|---|---|---|
| PLACED | ACCEPTED | Restaurant after payment |
| ACCEPTED | READY | Restaurant |
| READY | PICKED_UP | Assigned rider after accepting an offer |
| PICKED_UP | DELIVERED | Assigned rider |
| PLACED | CANCELLED | Customer or restaurant |
| ACCEPTED or READY | CANCELLED | Restaurant |

Cancellation releases pending or active slots. Delivered and cancelled orders are terminal. Refund settlement is outside this mock provider contract.

- Poll `GET /api/riders/:id/offers` as that rider for `{"offers":[{"offer_id":"...","order_id":"..."}]}`. Send `POST /api/riders/:id/offers/:offerId/accept` with `{}` within 30 seconds. Acceptance assigns the rider. The food remains READY until pickup.
- Read `GET /api/riders/:id/route` to see a combined pickup and drop-off list with per-stop ETAs. Riders with two slots can carry two orders. The route greedily visits nearby pickups first, then nearby drop-offs. It recomputes on movement or a change in the active batch.
- Read `GET /api/orders/:id` for a snapshot. For live tracking use the customer or admin token with a streaming client that supports headers.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "http://127.0.0.1:3107/api/orders/$ORDER_ID/track"
```

Each SSE `update` contains a full JSON order snapshot. The stream sends an immediate snapshot, changes after committed writes and a refresh every 10 seconds. Reconnect for current state. Slow readers are disconnected. Terminal snapshots omit the rider location and close the stream. The ETA uses great-circle distance times 1.3, 6 m/s travel speed, 90 seconds per pickup and 30 seconds per handoff. An unassigned order or stale location has a null ETA. A delivered order has zero remaining seconds.

### Grounded support

Send `POST /api/support/ask` as the owning customer or an admin.

```json
{"order_id":"<id>","question":"Why is it late?"}
```

A local multinomial Naive Bayes classifier recognizes tracking and delay questions, including “Where is my order?”. The support service calls `getOrder` with ownership checks, `getTracking` for live data and `classifyDelay` for an operational reason. It returns the answer, intent, order ID, recorded status, ETA, last rider location, delay reason and tool names. Customers may omit the ID to use their latest order. Admins must specify one.

Reasons include pending payment, restaurant confirmation, preparation, pending dispatch or offer, awaiting pickup, stale location, in transit and closed. They describe observable stages. The service has no traffic data or promised deadline and cannot attribute a delay to an unobserved cause. This small English intent model works offline and has limited coverage beyond those questions.

## Dispatch guarantees and scaling

- **Durable handoff.** The READY transaction also inserts a due job. The HTTP handler never searches for a rider. A worker on its own database connection polls every 75 ms and retries unmatched orders after a second. The durable job doubles as the offer timeout. A restart resumes outstanding work.
- **Race safety.** Each worker gets a SQLite write lock with `BEGIN IMMEDIATE` before selecting a due job and checking availability. A unique partial index allows one pending or active offer per order. A database trigger limits pending plus active offers to rider capacity. Accepting converts a reserved slot to active and records the rider in the same transaction. A trigger prevents reassignment. Delivery and cancellation release slots.
- **Late accepts.** The accept transaction reads the clock after acquiring the lock. A closed or expired offer returns 409 even before the worker sweeps it. The worker expires the old hold and tries untried riders by distance, then rotates through previous candidates. An offline rider must ping again to accept an unexpired offer.
- **Locations.** A ping overwrites one rider row and updates its SQLite R*Tree point in the same statement. Storage for positions scales with rider count. A bounding-box query narrows the candidates before exact Haversine distance and capacity checks. Server receipt time determines freshness. At 60 seconds a silent rider becomes ineligible. Existing assignments stay attached to avoid duplicate pickups.
- **Surge and limits.** With 20 or more due jobs the search radius expands from 5 km to 8 km. Per-route limits use the authenticated actor or the source IP for public endpoints. For example, a rider can send 120 pings per minute and a customer can make 60 support requests per minute. Excess requests get 429.
- **Operating limits.** Deploy one API instance with a durable local disk. WAL allows concurrent readers, with serialized writes. SSE subscriptions and rate counters live in the API process. For multiple API hosts, move assignment transactions and the queue to a shared transactional database, use a shared geospatial store and fan out committed events through a broker. Expired offer history and completed orders need a retention policy for long-running use.

## Verification

```sh
npm ci
npm test
npm run simulate
npm run simulate -- 300
```

The integration tests use real loopback HTTP, isolated SQLite files, four competing worker threads, concurrent accepts, signed raw webhooks and a real SSE reader. Tests also cover cancellation, offline filtering, timeouts, idempotency, admin access, surge and rate limiting.

The simulator starts an isolated evaluation server by default. It provisions 100 moving riders and 200 orders, pays each order, polls and accepts offers, exercises batched capacity, delivers and verifies each final assignment. It fails on duplicate assignments, excess load or a two-minute timeout. Set `BASE_URL=http://127.0.0.1:3107` to target a clean running evaluation instance instead. This creates persistent evaluation records. The script accelerates trip times and measures API throughput during a short burst.

## Deployment settings

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Random signing secret of at least 32 bytes. Required in production and for provisioning. Development falls back to an ephemeral key. |
| `WEBHOOK_SECRET` | Required payment signing key. The example contains the public evaluation value. |
| `ENABLE_EVAL` | Exactly `true` exposes unauthenticated test actor creation. Otherwise the route is absent. |
| `HOST`, `PORT` | Native defaults are `127.0.0.1` and `3107`. Compose publishes only on loopback. |
| `DB_PATH` | SQLite file on local persistent storage. |

For a hosted evaluation, mount a writable volume at `/data` for the container's node user, set the variables above and proxy HTTPS to port 3107 with SSE buffering disabled. Keep the test webhook secret and actor hook confined to evaluation. Before handling real orders, disable the hook and replace the public payment secret.
