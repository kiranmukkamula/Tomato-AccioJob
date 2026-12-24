# Tomato Food-Delivery Backend

Modular Node.js (CommonJS) backend for high-throughput order dispatch, rider location ingestion, live SSE tracking, signed payment webhooks, and database-grounded AI support.

Designed to fit within **Railway's 3-service Free tier limit**:
1. **`tomato-app`** — single container running two separate Node.js processes via `src/start.js` (`src/api.js` + `src/worker.js`)
2. **`postgres`** — authoritative relational store over Railway private networking
3. **`redis`** — BullMQ queues (`noeviction`), GEO index, Pub/Sub, and worker heartbeat

## Tech Stack
- **Runtime:** Node.js `>=20` (CommonJS), Express 4
- **Database:** PostgreSQL (`pg`) with transactional outbox, canonical row locking, and advisory migration locks
- **Cache / Queue / Realtime:** Redis (`ioredis` with `family: 0`), BullMQ, Redis GEO, Redis Pub/Sub
- **Validation & Security:** Zod v4 (`>=4.6.7`), JWT (`jsonwebtoken`), `bcryptjs`, raw-body HMAC-SHA256 (`crypto.timingSafeEqual`)
- **Docs & Testing:** OpenAPI 3.0 (`swagger-ui-express` at `/docs`), Jest, Supertest

## Folder Structure

```text
backend/
├── src/
│   ├── api.js                  # Express API entry point
│   ├── worker.js               # BullMQ worker, outbox relay, offline sweeper, GEO rebuild
│   ├── start.js                # Process supervisor (linked fail-fast + graceful shutdown)
│   ├── config/                 # env validation, constants, pg pool, ioredis factory
│   ├── db/
│   │   ├── migrate.js          # Single-connection pg_advisory_lock migrator
│   │   └── migrations/
│   │       └── 001_initial_schema.sql
│   ├── docs/openapi.js         # OpenAPI 3.0.3 spec
│   ├── middleware/             # auth, RBAC, Zod validate, rateLimit, errorHandler
│   ├── modules/
│   │   ├── auth/               # Register, login, /me
│   │   ├── eval/               # POST /api/eval/actors (PG + Redis init + compensation)
│   │   ├── health/             # /health and /health/ready
│   │   ├── orders/             # Idempotent creation, state machine, outbox writes
│   │   ├── payments/           # Raw-body HMAC webhook + payment_events idempotency
│   │   ├── riders/             # Location pings, GEO recovery, offline detection, offers
│   │   ├── dispatch/           # Outbox relay, BullMQ queues, canonical-lock dispatch engine
│   │   ├── tracking/           # Shared Redis Pub/Sub SSE gateway + Haversine ETA
│   │   └── support/            # DB-grounded tools, delay classifier, optional LLM adapter
│   └── utils/                  # logger, AppError helpers
├── scripts/simulator.js        # Configurable 200-order / 100-rider dispatch simulator
├── tests/                      # Jest + Supertest + live concurrency integration tests
├── docker-compose.yml          # Local PostgreSQL 16 + Redis 7
├── Dockerfile
└── railway.toml
```

## Prerequisites
- Node.js `>=20` and npm
- Docker Desktop (for local PostgreSQL & Redis integration tests and simulator)

## Environment Variables
Copy `.env.example` to `.env` (never commit `.env`):

| Variable | Default / Example | Purpose |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `PORT` | `8080` | HTTP port (injected by Railway) |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/tomato` | PostgreSQL connection URL |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `PG_POOL_MAX_API` | `8` | Max PG pool size for API process |
| `PG_POOL_MAX_WORKER` | `4` | Max PG pool size for Worker process |
| `JWT_SECRET` | *(set strong secret)* | JWT signing/verification secret |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Exact secret required by evaluator |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` |
| `OFFLINE_TIMEOUT_SECONDS` | `60` | Rider offline timeout & online key TTL |
| `OFFER_EXPIRY_SECONDS` | `30` | Dispatch offer expiry timeout |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `5000` | Worker heartbeat write frequency |
| `WORKER_HEARTBEAT_TTL_SECONDS` | `15` | Heartbeat TTL checked by `/health/ready` |
| `LLM_API_KEY` | *(optional)* | Enables optional LLM phrasing for `/api/support/ask` |

## Local Setup (Docker + Migrations + Run)

```bash
cd Tomato/backend
cp .env.example .env
npm install
docker compose up -d
npm run migrate
npm start
```

Or run API and Worker separately during debugging:
```bash
npm run start:api
npm run start:worker
```

## API Documentation & Contracts
- Swagger UI: **`GET /docs`**
- OpenAPI JSON: **`GET /docs.json`**
- Health: `GET /health` (liveness), `GET /health/ready` (checks API, PostgreSQL, Redis, Worker heartbeat)

### Evaluator Endpoints
1. `POST /api/eval/actors` (gated by `ENABLE_EVAL_HOOKS=true`)
   - Request: `{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}`
   - Response: `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`
2. `GET /api/riders/:id/offers`
   - Response: `{"offers": [{"offer_id", "order_id"}]}`
3. `POST /api/payments/webhook`
   - Secret: `whsec_aiopen_r2_test`
   - Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
   - Body: `{"id": "...", "type": "payment.succeeded", "data": {"order_id": "...", "amount": 200}}`
4. Order JSON always includes `id`, `status`, and `total`.

## Live Tracking (SSE)
Connect to `GET /api/orders/:id/track` with `Authorization: Bearer <token>`.
Emits `order_snapshot`, `rider_location`, `order_status`, `eta_update`, and `: heartbeat` every 20s.
Reconnects with `Last-Event-ID` receive a fresh authoritative snapshot from PostgreSQL.

## Testing & Simulator

```bash
# Run unit & in-memory Jest + Supertest suite
npm test

# Run live PostgreSQL/Redis concurrency & integration tests (requires running Docker services)
RUN_LIVE_TESTS=true DATABASE_URL=postgres://postgres:postgres@localhost:5432/tomato REDIS_URL=redis://localhost:6379 npm run test:live

# Run configurable 200-order / 100-rider simulator (requires running API + Worker + DB + Redis)
npm run simulate
# Custom flags:
node scripts/simulator.js --base-url http://localhost:8080 --orders 200 --riders 100 --accept-rate 0.85
```

## Railway Deployment (3 Services)
1. Provision **PostgreSQL** and **Redis** (set Redis `maxmemory-policy noeviction`).
2. Deploy `Tomato/backend` as **Service 1 (`tomato-app`)** using the included `Dockerfile` and `railway.toml`.
3. Set env variables on `tomato-app`:
   - `DATABASE_URL=${{Postgres.DATABASE_URL}}`
   - `REDIS_URL=${{Redis.REDIS_URL}}`
   - `JWT_SECRET=<strong-random-secret>`
   - `WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `ENABLE_EVAL_HOOKS=true`
4. Generate a public HTTPS domain on `tomato-app`.

## Known Limitations
- **Railway Free plan credit:** BullMQ workers maintain persistent Redis connections, keeping `tomato-app` and `redis` awake continuously and consuming the Free plan's monthly usage credit even when idle.
- **Single-replica ceiling:** Sharing 0.5 GB RAM / 1 vCPU between API and Worker suits the assignment evaluation load; true large-scale production would split API and workers into separate scaled services.
- **In-memory rate limiter:** `POST /api/support/ask` uses a per-process sliding window rate limiter (sufficient for single-replica Railway Free deployment).
