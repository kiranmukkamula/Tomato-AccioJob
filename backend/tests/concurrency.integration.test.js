'use strict';

/**
 * LIVE PostgreSQL + Redis concurrency & integration test suite.
 * Runs ONLY when RUN_LIVE_TESTS=true against real DATABASE_URL and REDIS_URL (e.g., via Docker Compose).
 */
const request = require('supertest');
const { runMigrations } = require('../src/db/migrate');
const { createPostgresPool, closePostgresPool } = require('../src/config/postgres');
const { createRedisClient, closeRedisClient } = require('../src/config/redis');
const { createApp } = require('../src/api');
const { computeWebhookSignature } = require('../src/modules/payments/payments.signature');
const { createDispatchQueue } = require('../src/modules/dispatch/dispatch.queues');
const { relayPendingOutboxEvents } = require('../src/modules/dispatch/dispatch.outbox');
const { createDispatchService } = require('../src/modules/dispatch/dispatch.service');
const { rebuildRiderGeoIndex } = require('../src/modules/riders/riders.service');

const shouldRun = process.env.RUN_LIVE_TESTS === 'true';
const describeLive = shouldRun ? describe : describe.skip;

function sign(rawBody, secret = 'whsec_aiopen_r2_test') {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${computeWebhookSignature(secret, String(ts), Buffer.from(rawBody, 'utf8'))}`;
}

describeLive('LIVE PostgreSQL + Redis concurrency and invariant tests', () => {
  let pool;
  let redis;
  let bullRedis;
  let dispatchQueue;
  let dispatchService;
  let app;

  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tomato',
    REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
    JWT_SECRET: 'live-test-jwt-secret-123456',
    WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    ENABLE_EVAL_HOOKS: true,
    OFFLINE_TIMEOUT_SECONDS: 60,
    OFFER_EXPIRY_SECONDS: 30,
    WORKER_HEARTBEAT_TTL_SECONDS: 15,
    LLM_API_KEY: '',
  };

  beforeAll(async () => {
    await runMigrations({ connectionString: env.DATABASE_URL });
    pool = createPostgresPool({ connectionString: env.DATABASE_URL, max: 12, name: 'live-test' });
    redis = createRedisClient({ url: env.REDIS_URL, name: 'live-test' });
    bullRedis = createRedisClient({ url: env.REDIS_URL, name: 'live-test-bull', forBullMQ: true });
    dispatchQueue = createDispatchQueue({ connection: bullRedis });
    dispatchService = createDispatchService({ pool, redisClient: redis, dispatchQueue, env });
    app = createApp({ pool, redisClient: redis, env, dispatchQueue, dispatchService });
  });

  afterAll(async () => {
    if (app) app.closeTrackingConnections();
    if (dispatchQueue) await dispatchQueue.close();
    if (bullRedis) await closeRedisClient(bullRedis);
    if (redis) await closeRedisClient(redis);
    if (pool) await closePostgresPool(pool);
  });

  async function assertInvariants() {
    const capViolations = await pool.query(
      'SELECT id FROM riders WHERE active_load + pending_offers_count > capacity OR active_load < 0 OR pending_offers_count < 0'
    );
    expect(capViolations.rowCount).toBe(0);

    const dupPending = await pool.query(
      `SELECT order_id FROM dispatch_offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1`
    );
    expect(dupPending.rowCount).toBe(0);

    const dupAccepted = await pool.query(
      `SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1`
    );
    expect(dupAccepted.rowCount).toBe(0);
  }

  test('parallel idempotency, dispatch races, duplicate webhooks, outbox relay, and Redis GEO rebuild', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 5, restaurants: 1, customers: 2, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 })
      .expect(201);

    const customer = actors.body.customers[0];
    const restaurant = actors.body.restaurants[0];
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Live Biryani', quantity: 2, price: 200 }],
      delivery_lat: 12.98,
      delivery_lng: 77.60,
    };

    // 1. Concurrent Idempotency-Key order creation
    const idemKey = `live-idem-${Date.now()}`;
    const orderResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', idemKey)
          .send(orderPayload)
      )
    );
    const uniqueOrderIds = new Set(orderResponses.map((r) => r.body.id));
    expect(uniqueOrderIds.size).toBe(1);
    const orderId = orderResponses[0].body.id;

    // 8. Concurrent duplicate payment webhooks
    const rawWh = JSON.stringify({ id: `live-evt-${Date.now()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 400 } });
    const whResults = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', sign(rawWh))
          .send(rawWh)
      )
    );
    expect(whResults.every((r) => r.status === 200)).toBe(true);
    expect(whResults.filter((r) => r.body.duplicate === false)).toHaveLength(1);

    // Move order to READY
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(200);

    // 9. Concurrent outbox relays
    await Promise.all([
      relayPendingOutboxEvents({ pool, dispatchQueue }),
      relayPendingOutboxEvents({ pool, dispatchQueue }),
    ]);

    // 2. Concurrent dispatch jobs for the same order
    await Promise.all(
      Array.from({ length: 5 }, () => dispatchService.processDispatchJob({ orderId }))
    );
    await assertInvariants();

    // 10. Redis GEO rebuild after flush
    await redis.del('riders:geo', 'riders:last_seen');
    const rebuilt = await rebuildRiderGeoIndex({ pool, redisClient: redis, offlineTimeoutSeconds: 60 });
    expect(rebuilt.rebuiltCount).toBeGreaterThanOrEqual(5);

    await assertInvariants();
  });
});
