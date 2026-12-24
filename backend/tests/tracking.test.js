'use strict';

const http = require('node:http');
const { createApp } = require('../src/api');
const { haversineDistanceKm, calculateOrderEta } = require('../src/modules/tracking/eta');
const { createTrackingPubSub } = require('../src/modules/tracking/pubsub');
const { createTrackingService } = require('../src/modules/tracking/tracking.service');
const { signAccessToken } = require('../src/modules/auth/auth.service');
const { createFakePg, createFakeRedis, createTestEnv } = require('./helpers/fakeInfra');

describe('SSE tracking, shared Pub/Sub, and Haversine ETA (in-memory doubles)', () => {
  test('computes Haversine ETA and handles missing coordinates safely', () => {
    expect(haversineDistanceKm(12.97, 77.59, 12.98, 77.60)).toBeGreaterThan(1);
    const missing = calculateOrderEta({
      order: { status: 'READY', delivery_lat: null, delivery_lng: null },
      restaurant: { lat: null, lng: null },
      rider: null,
    });
    expect(missing.available).toBe(false);
    expect(missing.is_estimate).toBe(true);
  });

  test('streams snapshot and live updates over a single shared Redis subscriber and cleans up on close', async () => {
    const env = createTestEnv();
    const pool = createFakePg();
    const redis = createFakeRedis();
    const pubsub = createTrackingPubSub({ subscriberClient: redis.subscriber, publisherClient: redis });
    const trackingService = createTrackingService({ pool, pubsub });

    const custId = '11111111-1111-4111-8111-111111111111';
    const orderId = '22222222-2222-4222-8222-222222222222';
    const restId = '33333333-3333-4333-8333-333333333333';
    pool.getState().restaurants.set(restId, { id: restId, lat: 12.97, lng: 77.59 });
    pool.getState().orders.set(orderId, {
      id: orderId, customer_id: custId, restaurant_id: restId, rider_id: null,
      status: 'READY', total: '200.00', delivery_lat: 12.98, delivery_lng: 77.60, updated_at: new Date().toISOString(),
    });

    const app = createApp({ pool, redisClient: redis, env, trackingPubSub: pubsub, trackingService, heartbeatIntervalMs: 80 });
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const token = signAccessToken({ userId: custId, role: 'customer', email: 'c@t.local' }, env.JWT_SECRET);

    const open = () =>
      new Promise((resolve) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: `/api/orders/${orderId}/track`, headers: { Authorization: `Bearer ${token}` } },
          (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk.toString('utf8'); });
            resolve({ req, status: res.statusCode, getText: () => text });
          }
        );
        req.end();
      });

    try {
      const c1 = await open();
      const c2 = await open();
      await new Promise((r) => setTimeout(r, 50));

      expect(c1.status).toBe(200);
      expect(c1.getText()).toContain('event: order_snapshot');
      expect(redis.subscribeCalls).toHaveLength(1);

      await trackingService.publishOrderStatusChange({ orderId });
      await new Promise((r) => setTimeout(r, 50));
      expect(c1.getText()).toContain('event: order_status');
      expect(c2.getText()).toContain('event: eta_update');

      c1.req.destroy();
      c2.req.destroy();
      await new Promise((r) => setTimeout(r, 50));
      expect(pubsub.getActiveChannelCount()).toBe(0);
    } finally {
      app.closeTrackingConnections();
      await pubsub.close();
      await new Promise((r) => server.close(r));
    }
  });
});
