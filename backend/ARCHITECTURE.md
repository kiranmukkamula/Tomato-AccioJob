# Tomato Backend — Architecture

This document describes the system architecture, data model, concurrency design, and engineering trade-offs for the Tomato food-delivery backend.

---

## 1. System Architecture Diagram

Deployed on **Railway within the 3-service Free tier limit** (no external hosting providers):

```mermaid
flowchart TB
  Client["Client / Evaluator / Swagger UI (/docs)"] -->|HTTPS / SSE| Edge["Railway Edge Proxy (TLS)"]

  subgraph App["Service 1: tomato-app (1 vCPU, 0.5 GB RAM)"]
    Sup["Supervisor (src/start.js)\nFail-fast + graceful SIGTERM"]
    subgraph API["Process A: API Server (src/api.js)"]
      Auth["Auth & RBAC (JWT, bcrypt, Zod v4)"]
      Orders["Orders + State Machine + Idempotency"]
      Pay["Payment Webhook (raw-body HMAC)"]
      RiderAPI["Rider Location + Offers + Accept"]
      SSE["SSE Tracking (shared Pub/Sub + ETA)"]
      Support["AI Support (DB tools + fallback)"]
      Eval["Eval Actors (ENABLE_EVAL_HOOKS)"]
    end
    subgraph Worker["Process B: Background Worker (src/worker.js)"]
      Relay["Outbox Relay (SKIP LOCKED, 5s)"]
      Disp["Dispatch Worker (BullMQ, GEO + PG locks)"]
      Exp["Offer Expiry Worker (30s delayed jobs)"]
      Sweep["Offline Sweeper (60s timeout, 15s)"]
      GeoRebuild["Redis GEO Rebuild (startup/reconnect)"]
    end
    Sup --> API
    Sup --> Worker
  end

  Edge --> API

  subgraph PG["Service 2: PostgreSQL 16 (Private Network)"]
    Tables[("Authoritative Tables\nusers, restaurants, riders,\norders, dispatch_offers,\ndispatch_outbox, payment_events,\nidempotency_keys")]
  end

  subgraph Redis["Service 3: Redis 7 (Private Network, noeviction)"]
    Geo[("riders:geo (GEOSET)\nriders:last_seen (ZSET)\nrider:online:<id> (TTL 60s)")]
    Queues[("BullMQ: dispatch\ndispatch-outbox-<id>\nexpire-offer-<id>")]
    PubSub[("Pub/Sub\norder:<orderId>:events\nworker:heartbeat")]
  end

  API -->|pg pool max=8| PG
  Worker -->|pg pool max=4| PG
  API -->|command / sub / queue| Redis
  Worker -->|command / queue / worker| Redis
```

### Process Lifecycle
- `src/db/migrate.js` runs **before** `src/start.js`, holding `pg_advisory_lock` on **one dedicated PostgreSQL connection** until all pending migrations finish.
- `src/start.js` spawns `api.js` and `worker.js` as separate OS processes sharing `process.env`.
- If either child exits unexpectedly, `start.js` immediately sends `SIGTERM` to the sibling (8s `SIGKILL` fallback) and exits non-zero so Railway restarts cleanly.
- `GET /health` reports API liveness; `GET /health/ready` checks API, PostgreSQL, Redis, and Redis `worker:heartbeat` freshness.

---

## 2. Data Model

PostgreSQL is the **single authoritative source of truth** (defined in [`001_initial_schema.sql`](src/db/migrations/001_initial_schema.sql)):

```mermaid
erDiagram
  users ||--o{ restaurants : owns
  users ||--o{ riders : "operates as"
  users ||--o{ orders : places
  restaurants ||--o{ orders : receives
  riders ||--o{ orders : delivers
  orders ||--o{ order_status_history : logs
  orders ||--o{ dispatch_offers : generates
  riders ||--o{ dispatch_offers : receives
  orders ||--o{ dispatch_outbox : emits
  orders ||--o{ payment_events : settles

  riders {
    uuid id PK
    uuid user_id FK
    int capacity "CHECK > 0"
    int active_load "CHECK >= 0"
    int pending_offers_count "CHECK >= 0"
    boolean is_online
    timestamptz last_seen_at
    double lat
    double lng
  }

  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "nullable"
    text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
    text payment_status "UNPAID|PAID"
    numeric total "server-calculated"
    jsonb items
    double delivery_lat
    double delivery_lng
    text delay_reason
    int version
  }

  dispatch_offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING|ACCEPTED|EXPIRED|REJECTED|CANCELLED"
    timestamptz expires_at
    timestamptz resolved_at
  }

  dispatch_outbox {
    bigserial id PK
    text event_type "ORDER_READY|ORDER_RETRY"
    uuid order_id FK
    jsonb payload
    text status "PENDING|PUBLISHED"
    int attempts
    timestamptz next_attempt_at
  }

  idempotency_keys {
    uuid actor_id PK
    text endpoint PK
    text key PK
    text request_hash
    int status_code
    jsonb response_body
  }

  payment_events {
    text event_id PK
    uuid order_id FK
    text event_type
    numeric amount
  }
```

### Critical Database Constraints & Indexes
| Constraint / Index | Purpose |
|---|---|
| `CHECK (active_load + pending_offers_count <= capacity)` | Guarantees pending offers reserve capacity and riders can never be overbooked. |
| `UNIQUE (order_id) WHERE status = 'PENDING'` (`uq_pending_offer_per_order`) | At most **one** active pending offer per order at any time. |
| `UNIQUE (order_id) WHERE status = 'ACCEPTED'` (`uq_accepted_offer_per_order`) | Mathematically prevents **double rider assignment**. |
| `PRIMARY KEY (actor_id, endpoint, key)` on `idempotency_keys` | Prevents duplicate orders on retried `POST /api/orders`. |
| `PRIMARY KEY (event_id)` on `payment_events` | Guarantees idempotent payment webhook processing. |
| Partial index on `dispatch_outbox (next_attempt_at, id) WHERE status = 'PENDING'` | Fast `FOR UPDATE SKIP LOCKED` relay scans. |
| Index on `riders (is_online, last_seen_at)` | Fast offline sweeps and Redis GEO rebuilds. |

---

## 3. Core Flows & Concurrency Control

### Canonical Row-Locking Order
Every transaction that modifies orders, riders, and offers acquires `SELECT ... FOR UPDATE` locks in the exact same order to prevent deadlocks:

```text
orders  →  riders (sorted by id ASC if multiple)  →  dispatch_offers
```

### Order → Dispatch → Offer Lifecycle
1. **`POST /api/orders`**: Uses `pg_advisory_xact_lock` on `(actor_id, endpoint, Idempotency-Key)`, calculates `total` on the server in integer cents, inserts `orders` + `order_status_history` + `idempotency_keys` atomically.
2. **`POST /api/payments/webhook`**: Uses `express.raw()` before `express.json()`. Verifies `X-Signature: t=<unix>,v1=<hex>` via `crypto.timingSafeEqual` with a 300s replay window and `whsec_aiopen_r2_test`. Deduplicates via `payment_events`, verifies exact amount, marks `PAID`, and transitions `PLACED → ACCEPTED`.
3. **`READY` transition**: Atomically writes `orders.status = 'READY'` and inserts a `dispatch_outbox` row. After commit, the API attempts a fast-path BullMQ enqueue using stable job ID **`dispatch-outbox-<outboxId>`** (note: BullMQ v6 forbids `:` in custom job IDs). If Redis is down, the 5s worker relay recovers pending rows with `FOR UPDATE SKIP LOCKED`.
4. **Nearest-rider matching**: Queries Redis `GEOSEARCH` across expanding tiers (`5 km / 25`, `10 km / 25`, `15 km / 50`), tries up to 10 eligible candidates, verifies online status + capacity in PostgreSQL, increments `pending_offers_count`, inserts a 30s `PENDING` offer, and schedules delayed job **`expire-offer-<offerId>`**.
5. **Offer acceptance / late acceptance**: Re-validates under canonical locks. If `expires_at <= NOW()`, executes normal expiry cleanup immediately (releases capacity once, inserts retry outbox row excluding that rider) and returns `409 OFFER_EXPIRED`. Otherwise converts `pending_offers_count` → `active_load` and assigns `orders.rider_id`.
6. **No eligible rider backoff**: Records `delay_reason = 'NO_RIDER_AVAILABLE'` and retries via `dispatch_outbox` (`5s` attempts 1–3, `10s` 4–6, `20s` 7–10, `30s` 11–20; clears excluded riders on attempt 11; stops after 20).

### Real-Time Tracking (SSE) & ETA
- `GET /api/orders/:id/track` emits `order_snapshot`, `order_status`, `rider_location`, `eta_update`, and `: heartbeat` every 20s.
- All SSE streams share **one Redis Pub/Sub subscriber** with reference-counted channel subscriptions (`order:<orderId>:events`) and auto-resubscribe on reconnect.
- Reconnects with `Last-Event-ID` always receive a fresh authoritative snapshot from PostgreSQL.
- ETA uses Haversine distance × `1.3` road-detour factor at `25 km/h` assumed speed (always marked `is_estimate: true`).

### AI Support (`POST /api/support/ask`)
- Enforces customer ownership, invokes 4 real DB tools (`get_order_details`, `get_rider_location`, `get_order_timeline`, `get_delay_reason`), classifies delay reasons strictly from database evidence (`PAYMENT_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_ASSIGNMENT_DELAY`, `RESTAURANT_PREPARATION_DELAY`, `RIDER_TRAVEL_DELAY`, `UNKNOWN`).
- Uses optional LLM phrasing when `LLM_API_KEY` is configured and falls back cleanly to a deterministic grounded response otherwise.

---

## 4. Engineering Trade-Offs

| Decision | Why We Chose It | Trade-Off / Future Scaling Path |
|---|---|---|
| **API + Worker in 1 container** (`src/start.js`) | Fits Railway's 3-service Free tier limit (`app`, `postgres`, `redis`) with separate OS processes and fail-fast supervision. | Limited to 1 replica (`0.5 GB RAM`, `1 vCPU`). At larger scale, deploy API and worker as separate horizontally scaled services. |
| **PostgreSQL-authoritative + Redis GEO index** | Redis provides O(log N) nearest-rider search; PostgreSQL guarantees ACID locking, capacity invariants, and durability. | Every dispatch candidate requires a short PG check after Redis lookup. Prevents stale/corrupt Redis state from ever double-assigning orders. |
| **Transactional Outbox + BullMQ fast path** | Zero lost dispatch events even if Redis is briefly unavailable when an order becomes `READY`. | Slight extra table write on `READY` + 5s relay poll when idle. |
| **In-place rider coordinate update in PG** | Keeps disk usage tiny (fits 0.5 GB volume limit) while enabling full Redis GEO rebuild after Redis restart. | Does not retain historical GPS breadcrumb trails. Add time-series/partitioned storage if route replay is needed later. |
| **SSE + 1 shared Redis Pub/Sub subscriber** | Simpler than WebSockets for one-way tracking updates; works seamlessly over HTTPS proxies; avoids 1 Redis connection per client. | One-way only (fine for order tracking). Use Redis Streams/history if clients need guaranteed replay of every missed coordinate. |
| **BullMQ always-connected worker** | Sub-second dispatch and accurate 30s delayed offer expiry without long `sleep` calls. | Continuous Redis traffic keeps Railway Free services awake and consumes monthly free credit even when idle. |
| **In-memory rate limiter on `/api/support/ask`** | Zero extra dependencies and sufficient for a single API replica. | State resets on restart and is per-process. Move to Redis-backed rate limiting when scaling to multiple API replicas. |
| **Optional LLM + deterministic DB fallback** | Core support never breaks or hallucinates when no LLM key is set or external APIs fail. | Fallback phrasing is templated rather than conversational. |

---

## 5. Verified Live Test Snapshot (Local Docker)

Verified against Docker **`postgres:16-alpine`** + **`redis:7-alpine`** + **BullMQ v6**:
- `npm run migrate`: Advisory lock acquired, `001_initial_schema.sql` applied, lock released cleanly.
- `npm test`: **7/7 suites, 10/10 tests passed** (in-memory doubles).
- `npm run test:live`: **Passed** (parallel `Idempotency-Key`, concurrent duplicate webhooks, concurrent outbox relays, concurrent dispatch, Redis GEO rebuild; zero warnings).
- `scripts/simulator.js` (`200` orders, `100` riders, `capacity: 2`, `acceptProbability: 0.85`):
  - `200/200` created, paid, and marked `READY`
  - `165` accepted (`34` with 1–3 expired offers, `1` unoffered before polling window ended; `total_pending: 0`)
  - **`0` duplicate assignments**, **`0` capacity violations**
- `npm audit --omit=dev`: **`0` production vulnerabilities** (`zod ^4.6.7`).
