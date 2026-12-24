'use strict';

const request = require('supertest');
const { createApp } = require('../src/api');
const { createFakePg, createFakeRedis, createTestEnv } = require('./helpers/fakeInfra');

describe('OpenAPI documentation', () => {
  test('GET /docs serves Swagger UI HTML and /docs.json lists all required endpoints', async () => {
    const app = createApp({ pool: createFakePg(), redisClient: createFakeRedis(), env: createTestEnv() });

    try {
      const docsHtml = await request(app).get('/docs/').expect(200);
      expect(docsHtml.headers['content-type']).toMatch(/text\/html/);

      const specRes = await request(app).get('/docs.json').expect(200);
      expect(specRes.body.openapi).toBe('3.0.3');

      const requiredPaths = [
        '/health',
        '/health/ready',
        '/api/auth/register',
        '/api/auth/login',
        '/api/auth/me',
        '/api/eval/actors',
        '/api/orders',
        '/api/orders/{id}',
        '/api/orders/{id}/status',
        '/api/orders/{id}/track',
        '/api/riders/{id}/location',
        '/api/riders/{id}/offers',
        '/api/riders/{id}/offers/{offerId}/accept',
        '/api/payments/webhook',
        '/api/support/ask',
      ];
      for (const pathKey of requiredPaths) {
        expect(specRes.body.paths).toHaveProperty(pathKey);
      }
      expect(specRes.body.paths['/api/payments/webhook'].post.description).toContain('whsec_aiopen_r2_test');
    } finally {
      app.closeTrackingConnections();
    }
  });
});
