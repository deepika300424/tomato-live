# Tomato Live

[![API checks](https://github.com/deepika300424/tomato-live/actions/workflows/test.yml/badge.svg)](https://github.com/deepika300424/tomato-live/actions/workflows/test.yml)

**Live API** · [https://api.tomato-live.workers.dev](https://api.tomato-live.workers.dev) · [Swagger UI](https://api.tomato-live.workers.dev/docs) · [Health](https://api.tomato-live.workers.dev/health)

Tomato Live handles paid food orders, nearby rider dispatch and live delivery tracking. The public evaluation service runs as a Worker with a persistent D1 database. The Docker version runs Fastify with a dispatch thread and SQLite. Both use the same schemas, order rules, route planner, support classifier and tool names.

## Try the live API

Open the live URL in a private browser window. The documentation, health check and evaluation actor endpoint are public. Protected operations use the test JWTs described under [test logins](#test-logins). Use synthetic order data only. The payment key is a public test fixture.

From a clean checkout, this example runs a complete paid order and prints live tracking events. It requires Node.js 22.18+ and leaves a completed evaluation order on the server.

```sh
BASE_URL=https://api.tomato-live.workers.dev npm run demo
```

[Architecture and data model](ARCHITECTURE.md) · [Environment template](.env.example) · [Test logins](#test-logins) · [Verification](#verification) · [AI usage log](#ai-usage-log)

## Feature status

| Area | Status | How to verify |
|---|---|---|
| M1 Authentication | Implemented | Four JWT roles, resource ownership, schema validation and uniform errors |
| M2 Order lifecycle | Implemented | Scoped idempotency keys, guarded transitions and cancellation rules |
| M3 Location ingestion | Implemented | Latest rider position, indexed proximity search and 60-second freshness cutoff |
| M4 Asynchronous dispatch | Implemented | Persistent queue, nearest eligible rider, timed offers and transactional capacity holds |
| M5 Tracking | Implemented | Authenticated SSE snapshots, movement and route-based ETA |
| M6 Payments | Implemented for the mock provider | Signed raw body, timestamp, amount and replay checks |
| M7 Support | Implemented for English tracking and delay questions | Local intent classifier, authorized tool calls and an admin delay report |
| G1 and G2 | Implemented | Concurrency tests and a simulator with 200 orders and 100 moving riders |
| Bonuses | Implemented | Combined stops, surge radius and rate limiting |
| Deployment | Public Worker and local Docker verified | Public Swagger UI, signed checkout and live tracking tested from a signed-out client. |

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

### Test logins

Open [public Swagger UI](https://api.tomato-live.workers.dev/docs) or run locally with `ENABLE_EVAL=true` and open [local Swagger UI](http://127.0.0.1:3107/docs) and run `POST /api/eval/actors` without authentication. Use this body in **Try it out**.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}
```

The same request works from a terminal.

```sh
curl -fsS https://api.tomato-live.workers.dev/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

Use **Authorize** in Swagger UI and paste the raw token for the current role. Switch tokens when changing roles. In HTTP clients include the `Bearer` prefix. No shared passwords or permanent test tokens are needed.

| Role | Credential source | First action |
|---|---|---|
| Customer | `customers[0].token` | Create an order using `restaurants[0].id` and an idempotency key |
| Restaurant | `restaurants[0].token` | Accept its paid order, then mark it READY |
| Rider | `riders[0].token` | Ping using `riders[0].id`, then poll offers for the same ID |
| Admin | Operator command below | Inspect `GET /api/admin/delays` |

Each array in the response contains objects with `id` and a 24-hour JWT `token`. Riders also have `capacity`. The first restaurant is at the reference point. Customers default to about 1.1 km away. Riders start offline until they ping. Coordinates are numeric decimal degrees.

The public hook does not issue admin tokens. In Docker or native development, a trusted operator can provision any role, including admin. This command uses the server's database and JWT secret. Keep its output private.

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

Each line requires `quantity`, at least one of `item_id` and `name`, and exactly one of `price` and `unit_price`. The response preserves the item identifier separately from the display name. Supply `delivery_location` or its alias `dropoff` to override the customer's default point.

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
  "https://api.tomato-live.workers.dev/api/orders/$ORDER_ID/track"
```

Each SSE `update` contains a full JSON order snapshot. The stream sends an immediate snapshot, changes after committed writes and a refresh every 10 seconds. Reconnect for current state. Slow readers are disconnected. Terminal snapshots omit the rider location and close the stream. The ETA uses great-circle distance times 1.3, 6 m/s travel speed, 90 seconds per pickup and 30 seconds per handoff. An unassigned order or stale location has a null ETA. A delivered order has zero remaining seconds.

### Grounded support

Send `POST /api/support/ask` as the owning customer or an admin.

```json
{"order_id":"<id>","question":"Why is it late?"}
```

A local multinomial Naive Bayes classifier recognizes tracking and delay questions, including “Where is my order?”. The support service calls `getOrder` with ownership checks, `getTracking` for live data and `classifyDelay` for an operational reason. It returns the answer, intent, order ID, recorded status, ETA, last rider location, delay reason and tool names. Customers may omit the ID to use their latest order. Admins must specify one.

For operations, `GET /api/admin/delays` lists the 100 least recently updated open orders with `order_id`, `status`, `delay_reason` and `age_seconds` since the last order update. Rider pings do not reset the order age. Only an admin token can read this report.

Reasons include pending payment, restaurant confirmation, preparation, pending dispatch or offer, awaiting pickup, stale location, in transit and closed. They describe observable stages. The service has no traffic data or promised deadline and cannot attribute a delay to an unobserved cause. This small English intent model works offline and has limited coverage beyond those questions.

## Dispatch guarantees and scaling

The READY update and dispatch job commit together. A separate worker chooses the nearest eligible rider. A pending offer reserves capacity before acceptance. The database permits just one live offer per order. Acceptance checks the deadline inside the transaction, so a late accept returns 409 even if the worker has yet to expire the record.

See [the architecture walkthrough](ARCHITECTURE.md#dispatch-and-race-safety) for the exact transaction boundaries, retry behavior and offline handling. The public Worker uses an indexed due timestamp on the order and asynchronous background work after requests. The Docker service runs a continuous loop on one host with a persistent SQLite volume.

## Verification

Run `npm ci` on the host first. The checks use temporary databases and local HTTP listeners by default. The server from the quick start can stay running.

| Command | What it verifies |
|---|---|
| `npm run test:edge` | Build the public Worker and exercise its handlers on a SQLite adapter with a temporary in-memory database |
| `npm test` | API contract, permissions, payment replay, order transitions, geo search, restart recovery, streaming, support and concurrency |
| `npm run timers` | Real elapsed 30-second offer expiry, late rejection, reassignment, 60-second offline cutoff and recovery |
| `npm run simulate` | Burst of 200 orders with 100 moving riders |
| `npm run simulate -- 300` | Over-capacity burst that requires freeing and reusing rider slots |
| `npm run soak` | 300 orders over 105 seconds with 100 moving riders and one authenticated SSE stream per order, with a 120-second deadline |

The [integration suite](test/api.test.js) races four dispatch workers on one queue and eight separate database connections on one acceptance. It checks that the winning rider owns the only active offer and that the other seven attempts fail. A separate payment race submits 20 requests against one order. Restart checks reopen the same database before and after dispatch.

The [simulator](scripts/simulate.js) creates and pays each order over HTTP. It checks assignment uniqueness, rider capacity and the final stored rider for every delivery. The paced run also checks all five statuses in order, live movement after pickup, positive ETAs while travelling and a final zero ETA without location. It reports median, 95th percentile and maximum time from READY to acceptance, including rider polling time.

One local paced run completed all 300 deliveries and verified 300 streams in 113.69 seconds, with 2,300 location writes, no duplicate assignments and no capacity violations. The 95th percentile from READY to simulated acceptance was 491 ms. Travel is accelerated. Results depend on hardware, client polling and rider availability. The [CI logs](https://github.com/deepika300424/tomato-live/actions/workflows/test.yml) show fresh measurements for each run.

The same test against Wrangler's local Worker and D1 emulator completed 300 orders and verified 300 streams in 114.84 seconds. With 100 moving riders it recorded 2,300 pings, zero duplicate assignments and zero capacity violations. The 95th percentile from READY to simulated acceptance was 878 ms. These measurements exclude internet latency and hosted service quotas.

To repeat that test with a fresh emulator, use the local `.env` from setup and run the following commands. Leave the server open and run `BASE_URL=http://127.0.0.1:8797 npm run soak` in another terminal.

```sh
npm run test:edge
npx wrangler@4 d1 migrations apply DB --config wrangler.example.jsonc --local
npx wrangler@4 dev --config wrangler.example.jsonc --local --port 8797
```

To exercise a separate running server, set `BASE_URL=http://127.0.0.1:3107` for the simulator. Use a clean evaluation instance with the matching webhook secret. This mode creates persistent data and already-online riders may receive offers.

The [public smoke test](edge/live-check.js) checks a 30-second offer timeout, fallback to a second rider and competing accepts. It sends location updates throughout the wait to keep both riders online. On an evaluation service you control, set `BASE_URL` and `WEBHOOK_SECRET`, then run `node edge/live-check.js`. This writes test records. The load figures above were measured locally.

## Public deployment

The [Worker source](edge/api.js) and [migration](edge/drizzle/0000_tomato.sql) use a Cloudflare D1 database bound as `DB`. The live deployment uses the Worker name `api` on the `tomato-live.workers.dev` subdomain. The [example configuration](wrangler.example.jsonc) uses `tomato-live` as the Worker name for a new account. Publishing is independent of GitHub CI. To create a separate evaluation deployment on a fresh Workers Free account, start from a clean checkout with Node.js 22.18+.

```sh
npm ci
npm run test:edge
npx wrangler@4 login --scopes account:read user:read workers_scripts:write d1:write
npx wrangler@4 d1 create tomato-live --location apac --no-update-config
cp wrangler.example.jsonc wrangler.jsonc
```

Put the new database ID in `wrangler.jsonc`. Keep this file local. Use a unique Worker and database name if the account already has a project named `tomato-live`. The template enables the public test hook. The following first deployment generates a private signing key and passes it to Wrangler along with the public mock provider key. The shell removes the temporary file on exit.

```sh
npx wrangler@4 d1 migrations apply DB --remote
(
  set -eu
  secrets_dir=$(mktemp -d)
  trap 'rm -f "$secrets_dir/secrets.json" && rmdir "$secrets_dir"' EXIT
  node -e 'console.log(JSON.stringify({JWT_SECRET:require("node:crypto").randomBytes(48).toString("hex"),WEBHOOK_SECRET:"whsec_aiopen_r2_test"}))' > "$secrets_dir/secrets.json"
  npx wrangler@4 deploy --secrets-file "$secrets_dir/secrets.json"
)
```

For subsequent releases, run `npm run test:edge`, `npx wrangler@4 d1 migrations apply DB --remote` and `npx wrangler@4 deploy` without the secrets file. This preserves the existing signing key. Verify the printed HTTPS origin with `/health`, `/docs` and `BASE_URL=https://YOUR_WORKER_HOST npm run demo`. Stay within the [Workers](https://developers.cloudflare.com/workers/platform/limits/) and [D1](https://developers.cloudflare.com/d1/platform/pricing/) free quotas. Run the full simulator locally.

The hosted stream reads persisted snapshots and a short lifecycle history. Each SSE connection closes after 40 reads or when the order finishes. Reconnect to get current state on a long delivery. The durable dispatch queue is drained by background tasks on activity, including rider pings and offer polls. If the whole service is idle, the next activity resumes pending work. Expired offers cannot be accepted during this gap.

## Deployment settings

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Random signing secret of at least 32 bytes. Required in production and for provisioning. Development falls back to an ephemeral key. |
| `WEBHOOK_SECRET` | Required payment signing key. The example contains the public evaluation value. |
| `ENABLE_EVAL` | Exactly `true` exposes unauthenticated test actor creation. Otherwise the route is absent. |
| `HOST`, `PORT` | Native defaults are `127.0.0.1` and `3107`. Compose publishes only on loopback. |
| `DB_PATH` | SQLite file on local persistent storage. |

For a Docker deployment on another host, mount a writable volume at `/data` for the container's node user, set the variables above and proxy HTTPS to port 3107 with SSE buffering disabled. Keep the test webhook secret and actor hook confined to evaluation. Before handling real orders, disable the hook and replace the public payment secret.


### Optional alternative Docker hosting

[render.yaml](render.yaml) is an optional [Render Blueprint](https://render.com/docs/blueprint-spec) for a Docker web service in Singapore with a 1 GB disk mounted at `/data`. Applying it creates [billable resources](https://render.com/pricing). The template generates a JWT signing key, disables automatic service deploys and prompts for `WEBHOOK_SECRET`. For evaluation only, enter the public mock value specified in the payment section. Keep the service at one instance and preserve the volume across restarts.

After a deployment, use the provider-assigned HTTPS origin. In a private browser session, verify that `/` opens Swagger UI, `/health` returns `{"ok":true}`, and the evaluation hook returns fresh tokens. From the checkout, set `BASE_URL` to that origin and run `npm run demo` with the matching mock webhook key. The demo creates a real test record. Keep hosting and storage active for the full evaluation period.

## AI usage log

| Date | Tool | Contribution and checks |
|---|---|---|
| 26 Dec 2026 | OpenAI Codex | Generated the backend from the supplied brief in an empty workspace, including the Fastify routes, SQLite schema, dispatch worker, tracking gateway, support classifier, simulator, tests and Docker setup. Ran the integration suite, the delivery demo and load simulations. |
| 26 Dec 2026 | OpenAI Codex | Reviewed the implementation, reproduced errors and changed actor validation, item identity, payment handling, rider freshness and stream handling. Added multi-connection race tests, real-time deadline checks, the paced simulator and CI jobs. |
| 26 Dec 2026 | OpenAI Codex | Prepared this README, the architecture diagrams and deployment template. Checked the Git history for credentials, validated the Blueprint schema and verified the local documentation in a fresh browser session. |
| 26 Dec 2026 | OpenAI Codex | Adapted the API for a public Worker with D1 storage, shared the order rules and support logic, added Worker checks, published the service and tested the public documentation, payments and live delivery flow. |
| 27 Dec 2026 | OpenAI Codex | Added a Wrangler deployment template, checked Swagger assets and ran the delivery, offer timeout, concurrent acceptance and 300-order tests in the local Cloudflare runtime. |
| 27 Dec 2026 | OpenAI Codex | Deployed the Worker and D1 schema to the project account, updated the live check to maintain rider pings, verified all 13 operations in a private browser window and tested a signed order, SSE, offer expiry and competing accepts on the published endpoint. |

The running support endpoint uses the local classifier in [src/support.js](src/support.js). It requires no hosted AI account. Its recorded tool names are `getOrder`, `getTracking` and `classifyDelay`.
