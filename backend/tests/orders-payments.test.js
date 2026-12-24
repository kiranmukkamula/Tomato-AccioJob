'use strict';

const request = require('supertest');
const { createApp } = require('../src/api');
const { computeWebhookSignature } = require('../src/modules/payments/payments.signature');
const { createFakePg, createFakeRedis, createFakeQueue, createTestEnv } = require('./helpers/fakeInfra');

function sign(rawBody, secret = 'whsec_aiopen_r2_test', ts = Math.floor(Date.now() / 1000)) {
  return `t=${ts},v1=${computeWebhookSignature(secret, String(ts), Buffer.from(rawBody, 'utf8'))}`;
}

describe('Orders, idempotency, state machine, and payment webhook (in-memory doubles)', () => {
  test('enforces idempotency, server-side total, payment gate, HMAC verification, and transitions', async () => {
    const pool = createFakePg();
    const redis = createFakeRedis();
    const queue = createFakeQueue();
    const app = createApp({ pool, redisClient: redis, env: createTestEnv(), dispatchQueue: queue });

    try {
      const actors = await request(app)
        .post('/api/eval/actors')
        .send({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 })
        .expect(201);
      const customer = actors.body.customers[0];
      const restaurant = actors.body.restaurants[0];

      const payload = {
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', quantity: 2, price: 150 }],
        delivery_lat: 12.98,
        delivery_lng: 77.60,
        total: 0.01,
      };

      const o1 = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'k1')
        .send(payload)
        .expect(201);
      expect(o1.body.total).toBe(300);

      const o1Replay = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${customer.token}`)
        .set('Idempotency-Key', 'k1')
        .send(payload)
        .expect(201);
      expect(o1Replay.body.id).toBe(o1.body.id);

      await request(app)
        .post(`/api/orders/${o1.body.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'ACCEPTED' })
        .expect(409);

      const raw = JSON.stringify({ id: 'evt_ok', type: 'payment.succeeded', data: { order_id: o1.body.id, amount: 300 } });
      await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sign(raw, 'wrong_secret'))
        .send(raw)
        .expect(401);

      const okWh = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sign(raw))
        .send(raw)
        .expect(200);
      expect(okWh.body.status).toBe('ACCEPTED');

      const dupWh = await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sign(raw))
        .send(raw)
        .expect(200);
      expect(dupWh.body.duplicate).toBe(true);

      await request(app)
        .post(`/api/orders/${o1.body.id}/status`)
        .set('Authorization', `Bearer ${restaurant.token}`)
        .send({ status: 'READY' })
        .expect(200);
      expect(pool.getState().dispatch_outbox).toHaveLength(1);
    } finally {
      app.closeTrackingConnections();
    }
  });
});
