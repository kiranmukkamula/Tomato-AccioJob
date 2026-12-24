'use strict';

const request = require('supertest');
const { createApp } = require('../src/api');
const { sweepOfflineRiders, rebuildRiderGeoIndex } = require('../src/modules/riders/riders.service');
const { createFakePg, createFakeRedis, createTestEnv } = require('./helpers/fakeInfra');

describe('Rider locations, offline detection, and Redis GEO recovery (in-memory doubles)', () => {
  test('validates ownership/bounds, sweeps offline riders, and rebuilds Redis GEO with remaining TTL', async () => {
    const pool = createFakePg();
    const redis = createFakeRedis();
    const app = createApp({ pool, redisClient: redis, env: createTestEnv() });

    try {
      const actors = await request(app)
        .post('/api/eval/actors')
        .send({ riders: 2, restaurants: 0, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 })
        .expect(201);
      const [r1, r2] = actors.body.riders;
      const [cust] = actors.body.customers;

      await request(app)
        .post(`/api/riders/${r1.id}/location`)
        .set('Authorization', `Bearer ${r1.token}`)
        .send({ lat: 12.975, lng: 77.595 })
        .expect(200);

      await request(app)
        .post(`/api/riders/${r1.id}/location`)
        .set('Authorization', `Bearer ${cust.token}`)
        .send({ lat: 12.975, lng: 77.595 })
        .expect(403);

      await request(app)
        .post(`/api/riders/${r2.id}/location`)
        .set('Authorization', `Bearer ${r1.token}`)
        .send({ lat: 12.975, lng: 77.595 })
        .expect(403);

      // Make r2 stale (>60s)
      const oldMs = Date.now() - 75000;
      pool.getState().riders.get(r2.id).last_seen_ms = oldMs;
      pool.getState().riders.get(r2.id).last_seen_at = new Date(oldMs).toISOString();
      redis.lastSeen.set(r2.id, oldMs);

      const swept = await sweepOfflineRiders({ pool, redisClient: redis, offlineTimeoutSeconds: 60 });
      expect(swept.markedOfflineCount).toBe(1);
      expect(redis.geo.has(r2.id)).toBe(false);

      // Flush Redis and rebuild from PG
      const twentySecAgo = Date.now() - 20000;
      pool.getState().riders.get(r1.id).last_seen_ms = twentySecAgo;
      pool.getState().riders.get(r1.id).last_seen_at = new Date(twentySecAgo).toISOString();
      redis.flushAll();

      const rebuilt = await rebuildRiderGeoIndex({ pool, redisClient: redis, offlineTimeoutSeconds: 60 });
      expect(rebuilt.rebuiltCount).toBe(1);
      expect(redis.geo.has(r1.id)).toBe(true);
      expect(redis.online.get(`rider:online:${r1.id}`).ttl).toBeLessThanOrEqual(41);
    } finally {
      app.closeTrackingConnections();
    }
  });
});
