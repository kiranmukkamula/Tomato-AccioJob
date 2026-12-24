'use strict';

const request = require('supertest');
const { createApp } = require('../src/api');
const { classifyDelay, DELAY_CATEGORIES } = require('../src/modules/support/support.tools');
const { createFakePg, createFakeRedis, createTestEnv } = require('./helpers/fakeInfra');

describe('AI support and delay classification (in-memory doubles)', () => {
  test('classifies delays strictly from evidence and returns grounded fallback answers', async () => {
    const now = Date.now();
    expect(
      classifyDelay({ order: { status: 'PLACED', payment_status: 'UNPAID', placed_at: new Date(now - 600000).toISOString() }, nowMs: now }).category
    ).toBe(DELAY_CATEGORIES.PAYMENT_DELAY);
    expect(
      classifyDelay({ order: { status: 'READY', rider_id: null, delay_reason: 'NO_RIDER_AVAILABLE' }, nowMs: now }).category
    ).toBe(DELAY_CATEGORIES.NO_RIDER_AVAILABLE);
    expect(
      classifyDelay({ order: { status: 'ACCEPTED', accepted_at: new Date(now - 60000).toISOString() }, nowMs: now }).category
    ).toBe(DELAY_CATEGORIES.UNKNOWN);

    const pool = createFakePg();
    const redis = createFakeRedis();
    const app = createApp({ pool, redisClient: redis, env: createTestEnv(), supportRateLimitMax: 5 });

    try {
      const actors = await request(app)
        .post('/api/eval/actors')
        .send({ riders: 1, restaurants: 1, customers: 2, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 })
        .expect(201);
      const [c1, c2] = actors.body.customers;
      const [rest] = actors.body.restaurants;

      const order = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${c1.token}`)
        .set('Idempotency-Key', 'sup-ord-1')
        .send({ restaurant_id: rest.id, items: [{ name: 'Idli', quantity: 2, price: 60 }], delivery_lat: 12.98, delivery_lng: 77.60 })
        .expect(201);

      const ask = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${c1.token}`)
        .send({ order_id: order.body.id, question: 'Where is my order and why is it late?' })
        .expect(200);
      expect(ask.body.source).toBe('deterministic_fallback');
      expect(ask.body.tools_called).toHaveLength(4);
      expect(ask.body.answer).toContain('PLACED');

      await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${c2.token}`)
        .send({ order_id: order.body.id, question: 'Where is my order?' })
        .expect(403);
    } finally {
      app.closeTrackingConnections();
    }
  });
});
