'use strict';

const request = require('supertest');
const { createApp } = require('../src/api');
const { createFakePg, createFakeRedis, createTestEnv } = require('./helpers/fakeInfra');

describe('Auth, RBAC, validation, errors, and eval actors (in-memory doubles)', () => {
  test('registers, logs in, rejects duplicate email and bad tokens', async () => {
    const app = createApp({ pool: createFakePg(), redisClient: createFakeRedis(), env: createTestEnv() });
    try {
      const reg = await request(app)
        .post('/api/auth/register')
        .send({ name: 'Alice', email: 'Alice@Example.com', password: 'password123', role: 'customer' })
        .expect(201);
      expect(reg.body.user.email).toBe('alice@example.com');
      expect(typeof reg.body.token).toBe('string');

      await request(app)
        .post('/api/auth/register')
        .send({ name: 'Alice', email: 'alice@example.com', password: 'password123', role: 'customer' })
        .expect(409);

      const login = await request(app)
        .post('/api/auth/login')
        .send({ email: 'alice@example.com', password: 'password123' })
        .expect(200);

      await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${login.body.token}`)
        .expect(200);

      await request(app).get('/api/auth/me').expect(401);
      await request(app).get('/api/auth/me').set('Authorization', 'Bearer bad.jwt.token').expect(401);
    } finally {
      app.closeTrackingConnections();
    }
  });

  test('POST /api/eval/actors preserves contract, seeds Redis, gates flag, and compensates on Redis failure', async () => {
    const pool = createFakePg();
    const redis = createFakeRedis();
    const app = createApp({ pool, redisClient: redis, env: createTestEnv() });

    try {
      const res = await request(app)
        .post('/api/eval/actors')
        .send({ riders: 2, restaurants: 1, customers: 2, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 })
        .expect(201);

      expect(res.body.riders).toHaveLength(2);
      expect(res.body.restaurants).toHaveLength(1);
      expect(res.body.customers).toHaveLength(2);
      expect(res.body.riders[0]).toHaveProperty('capacity', 2);
      expect(redis.geo.size).toBe(2);
    } finally {
      app.closeTrackingConnections();
    }

    const disabledApp = createApp({ pool, redisClient: redis, env: createTestEnv({ ENABLE_EVAL_HOOKS: false }) });
    try {
      await request(disabledApp)
        .post('/api/eval/actors')
        .send({ riders: 1, restaurants: 0, customers: 0, near: { lat: 12.97, lng: 77.59 } })
        .expect(404);
    } finally {
      disabledApp.closeTrackingConnections();
    }

    const failPool = createFakePg();
    const failRedis = createFakeRedis();
    failRedis.setFailPipeline(true);
    const failApp = createApp({ pool: failPool, redisClient: failRedis, env: createTestEnv() });
    try {
      await request(failApp)
        .post('/api/eval/actors')
        .send({ riders: 2, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } })
        .expect(503);
      expect(failPool.getState().riders.size).toBe(0);
      expect(failPool.getState().users.size).toBe(0);
    } finally {
      failApp.closeTrackingConnections();
    }
  });
});
