'use strict';

const http = require('node:http');
const express = require('express');
const { loadEnv } = require('./config/env');
const { createPostgresPool, closePostgresPool } = require('./config/postgres');
const { createRedisClient, closeRedisClient } = require('./config/redis');
const { createHealthRouter } = require('./modules/health/health.routes');
const { createAuthRouter } = require('./modules/auth/auth.routes');
const { createEvalRouter } = require('./modules/eval/eval.routes');
const { createOrdersRouter } = require('./modules/orders/orders.routes');
const { createPaymentsWebhookRouter } = require('./modules/payments/payments.routes');
const { createRidersRouter } = require('./modules/riders/riders.routes');
const { createDispatchQueue } = require('./modules/dispatch/dispatch.queues');
const { publishOutboxEventFastPath } = require('./modules/dispatch/dispatch.outbox');
const { createDispatchService } = require('./modules/dispatch/dispatch.service');
const { createTrackingPubSub } = require('./modules/tracking/pubsub');
const { createTrackingService } = require('./modules/tracking/tracking.service');
const { createTrackingRouter } = require('./modules/tracking/tracking.routes');
const swaggerUi = require('swagger-ui-express');
const { openapiSpec } = require('./docs/openapi');
const { createSupportRouter } = require('./modules/support/support.routes');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const logger = require('./utils/logger');

function createApp({
  pool,
  redisClient,
  env,
  dispatchQueue,
  dispatchService,
  trackingPubSub,
  trackingService,
  heartbeatIntervalMs,
  supportLlmGenerator,
  supportRateLimitMax,
  onOrderReady,
  onStatusChanged,
  onLocationUpdated,
}) {
  const app = express();
  app.disable('x-powered-by');

  const resolvedTrackingPubSub =
    trackingPubSub ||
    createTrackingPubSub({ subscriberClient: null, publisherClient: redisClient });

  const resolvedTrackingService =
    trackingService ||
    createTrackingService({ pool, pubsub: resolvedTrackingPubSub });

  const resolvedOnStatusChanged =
    onStatusChanged ||
    (({ orderId }) => resolvedTrackingService.publishOrderStatusChange({ orderId }));

  const resolvedOnLocationUpdated =
    onLocationUpdated ||
    ((payload) => resolvedTrackingService.publishRiderLocationUpdate(payload));

  const resolvedDispatchService =
    dispatchService ||
    createDispatchService({
      pool,
      redisClient,
      dispatchQueue,
      env,
      onOfferAccepted: ({ orderId }) => resolvedTrackingService.publishOrderStatusChange({ orderId }),
    });

  const resolvedOnOrderReady =
    onOrderReady ||
    (dispatchQueue
      ? ({ outboxId, orderId }) =>
          publishOutboxEventFastPath({ pool, dispatchQueue, outboxId, orderId })
      : undefined);

  // Health & OpenAPI documentation routes
  app.use(createHealthRouter({ pool, redisClient, env }));
  app.get('/docs.json', (_req, res) => res.status(200).json(openapiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapiSpec));

  // Raw-body payment webhook MUST be mounted before express.json() so HMAC verifies exact bytes.
  app.use(
    '/api/payments',
    createPaymentsWebhookRouter({
      pool,
      webhookSecret: env.WEBHOOK_SECRET,
      onPaymentSucceeded: ({ orderId }) => resolvedTrackingService.publishOrderStatusChange({ orderId }),
    })
  );

  app.use(express.json({ limit: '256kb' }));

  // API routes
  app.use('/api/auth', createAuthRouter({ pool, jwtSecret: env.JWT_SECRET }));
  app.use('/api/eval', createEvalRouter({ pool, redisClient, env }));
  app.use(
    '/api/orders',
    createOrdersRouter({
      pool,
      jwtSecret: env.JWT_SECRET,
      onOrderReady: resolvedOnOrderReady,
      onStatusChanged: resolvedOnStatusChanged,
    })
  );

  const trackingRouter = createTrackingRouter({
    jwtSecret: env.JWT_SECRET,
    trackingService: resolvedTrackingService,
    pubsub: resolvedTrackingPubSub,
    heartbeatIntervalMs,
  });
  app.use('/api/orders', trackingRouter);

  app.use(
    '/api/riders',
    createRidersRouter({
      pool,
      redisClient,
      env,
      dispatchService: resolvedDispatchService,
      onLocationUpdated: resolvedOnLocationUpdated,
    })
  );

  const supportRouter = createSupportRouter({
    pool,
    env,
    llmGenerator: supportLlmGenerator,
    rateLimitMax: supportRateLimitMax,
  });
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  app.closeTrackingConnections = () => {
    trackingRouter.closeAllConnections();
    if (typeof supportRouter.closeRateLimiter === 'function') {
      supportRouter.closeRateLimiter();
    }
  };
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
  const trackingSubscriberClient = createRedisClient({
    url: env.REDIS_URL,
    name: 'api-tracking-subscriber',
  });
  const bullRedisClient = createRedisClient({
    url: env.REDIS_URL,
    name: 'api-bullmq',
    forBullMQ: true,
  });
  const dispatchQueue = createDispatchQueue({ connection: bullRedisClient });
  const trackingPubSub = createTrackingPubSub({
    subscriberClient: trackingSubscriberClient,
    publisherClient: redisClient,
  });

  const app = createApp({ pool, redisClient, env, dispatchQueue, trackingPubSub });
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
      if (typeof app.closeTrackingConnections === 'function') {
        app.closeTrackingConnections();
      }
      await new Promise((resolve) => server.close(resolve));
      await Promise.allSettled([
        trackingPubSub.close(),
        dispatchQueue.close(),
        closeRedisClient(trackingSubscriberClient),
        closeRedisClient(bullRedisClient),
        closeRedisClient(redisClient),
        closePostgresPool(pool),
      ]);
      logger.info('API shutdown complete', { pid: process.pid });
      process.exit(0);
    } catch (error) {
      logger.error('API shutdown error', { error: error.message });
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { server, app, pool, redisClient, dispatchQueue, trackingPubSub };
}

if (require.main === module) {
  startApi().catch((error) => {
    logger.error('API failed to start', { error: error.message });
    process.exit(1);
  });
}

module.exports = { createApp, startApi };
