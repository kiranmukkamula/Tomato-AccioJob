'use strict';

const request = require('supertest');
const { createApp } = require('../src/api');
const { computeWebhookSignature } = require('../src/modules/payments/payments.signature');
const { buildDispatchJobId } = require('../src/modules/dispatch/dispatch.queues');
const { getRetryDelaySeconds, getNextRetryPlan } = require('../src/modules/dispatch/dispatch.policy');
const { createDispatchService } = require('../src/modules/dispatch/dispatch.service');
const { createFakePg, createFakeRedis, createFakeQueue, createTestEnv } = require('./helpers/fakeInfra');

function sign(rawBody, secret = 'whsec_aiopen_r2_test') {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${computeWebhookSignature(secret, String(ts), Buffer.from(rawBody, 'utf8'))}`;
}

describe('Dispatch engine, outbox stable job IDs, and offer lifecycle (in-memory doubles)', () => {
  test('uses exact retry backoff schedule and resets excluded riders on attempt 11', () => {
    expect(getRetryDelaySeconds(1)).toBe(5);
    expect(getRetryDelaySeconds(4)).toBe(10);
    expect(getRetryDelaySeconds(7)).toBe(20);
    expect(getRetryDelaySeconds(11)).toBe(30);
    expect(getNextRetryPlan({ attempt: 10, excludedRiderIds: ['r1'] }).nextExcludedRiderIds).toEqual([]);
    expect(getNextRetryPlan({ attempt: 20, excludedRiderIds: ['r1'] }).shouldRetry).toBe(false);
  });

  test('prevents duplicate offers, double acceptance, double expiry release, and late acceptance', async () => {
    const pool = createFakePg();
    const redis = createFakeRedis();
    const queue = createFakeQueue();
    const env = createTestEnv();
    const dispatchService = createDispatchService({ pool, redisClient: redis, dispatchQueue: queue, env });
    const app = createApp({ pool, redisClient: redis, env, dispatchQueue: queue, dispatchService });

    try {
      const actors = await request(app)
        .post('/api/eval/actors')
        .send({ riders: 2, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 1 })
        .expect(201);
      const [r1, r2] = actors.body.riders;
      const [rest] = actors.body.restaurants;
      const [cust] = actors.body.customers;

      const order = await request(app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust.token}`)
        .set('Idempotency-Key', 'disp-ord-1')
        .send({ restaurant_id: rest.id, items: [{ name: 'Roll', quantity: 1, price: 120 }], delivery_lat: 12.98, delivery_lng: 77.60 })
        .expect(201);

      const rawWh = JSON.stringify({ id: 'evt_disp_1', type: 'payment.succeeded', data: { order_id: order.body.id, amount: 120 } });
      await request(app)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Signature', sign(rawWh))
        .send(rawWh)
        .expect(200);

      await request(app)
        .post(`/api/orders/${order.body.id}/status`)
        .set('Authorization', `Bearer ${rest.token}`)
        .send({ status: 'READY' })
        .expect(200);

      const outboxId = pool.getState().dispatch_outbox[0].id;
      expect(queue.jobs.has(buildDispatchJobId(outboxId))).toBe(true);

      const [d1, d2] = await Promise.all([
        dispatchService.processDispatchJob({ orderId: order.body.id }),
        dispatchService.processDispatchJob({ orderId: order.body.id }),
      ]);
      expect([d1.status, d2.status].sort()).toEqual(['ALREADY_OFFERED', 'OFFER_CREATED']);
      const offerId = d1.offerId || d2.offerId;

      const offers = await request(app)
        .get(`/api/riders/${r1.id}/offers`)
        .set('Authorization', `Bearer ${r1.token}`)
        .expect(200);
      expect(offers.body).toEqual({ offers: [{ offer_id: offerId, order_id: order.body.id }] });

      // Duplicate expiry releases capacity exactly once
      const [ex1, ex2] = await Promise.all([
        dispatchService.expireOffer({ offerId }),
        dispatchService.expireOffer({ offerId }),
      ]);
      expect([ex1.status, ex2.status].sort()).toEqual(['EXPIRED', 'NO_OP']);
      expect(pool.getState().riders.get(r1.id).pending_offers_count).toBe(0);

      // Retry assigns next rider (r2), then late accept expires immediately
      const retry = await dispatchService.processDispatchJob({ orderId: order.body.id, excludedRiderIds: [r1.id] });
      expect(retry.riderId).toBe(r2.id);
      pool.getState().dispatch_offers.get(retry.offerId).expires_at = new Date(Date.now() - 1000).toISOString();

      const lateRes = await request(app)
        .post(`/api/riders/${r2.id}/offers/${retry.offerId}/accept`)
        .set('Authorization', `Bearer ${r2.token}`)
        .expect(409);
      expect(lateRes.body.error.code).toBe('OFFER_EXPIRED');
      expect(pool.getState().riders.get(r2.id).pending_offers_count).toBe(0);
    } finally {
      app.closeTrackingConnections();
    }
  });
});
