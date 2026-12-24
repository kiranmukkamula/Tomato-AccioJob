'use strict';

const http = require('node:http');
const express = require('express');
const { loadEnv } = require('./config/env');
const { createPostgresPool, closePostgresPool } = require('./config/postgres');
const { createRedisClient, closeRedisClient } = require('./config/redis');
const { createHealthRouter } = require('./modules/health/health.routes');
const { createAuthRouter } = require('./modules/auth/auth.routes');
const { createEvalRouter } = require('./modules/eval/eval.routes');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const logger = require('./utils/logger');

function createApp({ pool, redisClient, env }) {
  const app = express();
  app.disable('x-powered-by');

  // Health routes do not depend on JSON parsing.
  app.use(createHealthRouter({ pool, redisClient, env }));

  // Note: Step 3 mounts POST /api/payments/webhook with express.raw() BEFORE express.json().
  app.use(express.json({ limit: '256kb' }));

  // API routes
  app.use('/api/auth', createAuthRouter({ pool, jwtSecret: env.JWT_SECRET }));
  app.use('/api/eval', createEvalRouter({ pool, redisClient, env }));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

async function startApi() {
  const env = loadEnv();
  const pool = createPostgresPool({
    connectionString: env.DATABASE_URL,
    max: env.PG_POOL_MAX_API,
    name: 'api',
  });
  const redisClient = createRedisClient({
    url: env.REDIS_URL,
    name: 'api-commands',
  });

  const app = createApp({ pool, redisClient, env });
  const server = http.createServer(app);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(env.PORT, '0.0.0.0', resolve);
  });

  logger.info('API server listening', { port: env.PORT, pid: process.pid, env: env.NODE_ENV });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('API shutting down', { signal, pid: process.pid });

    const forceTimer = setTimeout(() => {
      logger.error('API forced exit after shutdown timeout');
      process.exit(1);
    }, 8000);
    forceTimer.unref();

    try {
      await new Promise((resolve) => server.close(resolve));
      await Promise.allSettled([closeRedisClient(redisClient), closePostgresPool(pool)]);
      logger.info('API shutdown complete', { pid: process.pid });
      process.exit(0);
    } catch (error) {
      logger.error('API shutdown error', { error: error.message });
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { server, app, pool, redisClient };
}

if (require.main === module) {
  startApi().catch((error) => {
    logger.error('API failed to start', { error: error.message });
    process.exit(1);
  });
}

module.exports = { createApp, startApi };
