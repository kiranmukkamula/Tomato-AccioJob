'use strict';

const { Worker } = require('bullmq');
const { loadEnv } = require('./config/env');
const { REDIS_KEYS, QUEUE_NAMES } = require('./config/constants');
const { createPostgresPool, closePostgresPool } = require('./config/postgres');
const { createRedisClient, closeRedisClient } = require('./config/redis');
const { sweepOfflineRiders, rebuildRiderGeoIndex } = require('./modules/riders/riders.service');
const { JOB_NAMES, createDispatchQueue } = require('./modules/dispatch/dispatch.queues');
const { relayPendingOutboxEvents } = require('./modules/dispatch/dispatch.outbox');
const { createDispatchService } = require('./modules/dispatch/dispatch.service');
const { createTrackingPubSub } = require('./modules/tracking/pubsub');
const { createTrackingService } = require('./modules/tracking/tracking.service');
const logger = require('./utils/logger');

const OFFLINE_SWEEP_INTERVAL_MS = 15000;
const OUTBOX_RELAY_INTERVAL_MS = 5000;

async function startWorker() {
  const env = loadEnv();
  const startedAt = new Date().toISOString();

  const pool = createPostgresPool({
    connectionString: env.DATABASE_URL,
    max: env.PG_POOL_MAX_WORKER,
    name: 'worker',
  });

  const redisClient = createRedisClient({
    url: env.REDIS_URL,
    name: 'worker-commands',
  });

  const bullQueueConnection = createRedisClient({
    url: env.REDIS_URL,
    name: 'worker-bullmq-queue',
    forBullMQ: true,
  });

  const bullWorkerConnection = createRedisClient({
    url: env.REDIS_URL,
    name: 'worker-bullmq-consumer',
    forBullMQ: true,
  });

  const dispatchQueue = createDispatchQueue({ connection: bullQueueConnection });
  const trackingPubSub = createTrackingPubSub({ subscriberClient: null, publisherClient: redisClient });
  const trackingService = createTrackingService({ pool, pubsub: trackingPubSub });
  const dispatchService = createDispatchService({
    pool,
    redisClient,
    dispatchQueue,
    env,
    onOfferAccepted: ({ orderId }) => trackingService.publishOrderStatusChange({ orderId }),
  });

  const dispatchWorker = new Worker(
    QUEUE_NAMES.DISPATCH,
    async (job) => {
      if (job.name === JOB_NAMES.DISPATCH_ORDER) {
        return dispatchService.processDispatchJob({
          outboxId: job.data.outboxId,
          orderId: job.data.orderId,
          attempt: job.data.attempt || 1,
          excludedRiderIds: job.data.excludedRiderIds || [],
        });
      }

      if (job.name === JOB_NAMES.EXPIRE_OFFER) {
        return dispatchService.expireOffer({
          offerId: job.data.offerId,
        });
      }

      logger.warn('Received unknown dispatch job name', { jobName: job.name, jobId: job.id });
      return { status: 'IGNORED' };
    },
    {
      connection: bullWorkerConnection,
      concurrency: 5,
    }
  );

  dispatchWorker.on('failed', (job, error) => {
    logger.error('Dispatch job failed', {
      jobId: job ? job.id : null,
      jobName: job ? job.name : null,
      error: error.message,
    });
  });

  let rebuildInProgress = false;
  async function safeRebuildGeo(reason) {
    if (rebuildInProgress) return;
    rebuildInProgress = true;
    try {
      await rebuildRiderGeoIndex({
        pool,
        redisClient,
        offlineTimeoutSeconds: env.OFFLINE_TIMEOUT_SECONDS,
      });
    } catch (error) {
      logger.warn('Failed to rebuild rider GEO index', { reason, error: error.message });
    } finally {
      rebuildInProgress = false;
    }
  }

  let sweepInProgress = false;
  async function safeSweepOffline() {
    if (sweepInProgress) return;
    sweepInProgress = true;
    try {
      await sweepOfflineRiders({
        pool,
        redisClient,
        offlineTimeoutSeconds: env.OFFLINE_TIMEOUT_SECONDS,
      });
    } catch (error) {
      logger.warn('Offline rider sweep failed', { error: error.message });
    } finally {
      sweepInProgress = false;
    }
  }

  let outboxRelayInProgress = false;
  async function safeRelayOutbox() {
    if (outboxRelayInProgress) return;
    outboxRelayInProgress = true;
    try {
      await relayPendingOutboxEvents({
        pool,
        dispatchQueue,
        batchSize: 20,
      });
    } catch (error) {
      logger.warn('Outbox relay sweep failed', { error: error.message });
    } finally {
      outboxRelayInProgress = false;
    }
  }

  async function writeHeartbeat() {
    const payload = JSON.stringify({
      pid: process.pid,
      startedAt,
      lastBeatAt: new Date().toISOString(),
      status: 'ok',
    });
    try {
      await redisClient.set(
        REDIS_KEYS.WORKER_HEARTBEAT,
        payload,
        'EX',
        env.WORKER_HEARTBEAT_TTL_SECONDS
      );
    } catch (error) {
      logger.warn('Failed to write worker heartbeat', { error: error.message });
    }
  }

  // Rebuild Redis GEO on every reconnect (including after a Redis restart).
  let hasConnectedOnce = false;
  redisClient.on('ready', () => {
    if (hasConnectedOnce) {
      logger.info('Redis reconnected; triggering rider GEO rebuild');
      safeRebuildGeo('reconnect');
    } else {
      hasConnectedOnce = true;
    }
  });

  await writeHeartbeat();
  await safeRebuildGeo('startup');
  await dispatchService.recoverOverdueOffers().catch((error) => {
    logger.warn('Startup overdue offer recovery failed', { error: error.message });
  });
  await safeRelayOutbox();

  const heartbeatTimer = setInterval(writeHeartbeat, env.WORKER_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  const offlineSweepTimer = setInterval(safeSweepOffline, OFFLINE_SWEEP_INTERVAL_MS);
  offlineSweepTimer.unref();

  const outboxRelayTimer = setInterval(safeRelayOutbox, OUTBOX_RELAY_INTERVAL_MS);
  outboxRelayTimer.unref();

  logger.info('Worker process started', {
    pid: process.pid,
    heartbeatIntervalMs: env.WORKER_HEARTBEAT_INTERVAL_MS,
    heartbeatTtlSeconds: env.WORKER_HEARTBEAT_TTL_SECONDS,
    offlineSweepIntervalMs: OFFLINE_SWEEP_INTERVAL_MS,
    outboxRelayIntervalMs: OUTBOX_RELAY_INTERVAL_MS,
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Worker shutting down', { signal, pid: process.pid });

    clearInterval(heartbeatTimer);
    clearInterval(offlineSweepTimer);
    clearInterval(outboxRelayTimer);

    const forceTimer = setTimeout(() => {
      logger.error('Worker forced exit after shutdown timeout');
      process.exit(1);
    }, 8000);
    forceTimer.unref();

    try {
      try {
        await redisClient.del(REDIS_KEYS.WORKER_HEARTBEAT);
      } catch (_err) {
        // Ignore cleanup failure when Redis is already unavailable during shutdown.
      }
      await Promise.allSettled([
        dispatchWorker.close(),
        dispatchQueue.close(),
        closeRedisClient(bullWorkerConnection),
        closeRedisClient(bullQueueConnection),
        closeRedisClient(redisClient),
        closePostgresPool(pool),
      ]);
      logger.info('Worker shutdown complete', { pid: process.pid });
      process.exit(0);
    } catch (error) {
      logger.error('Worker shutdown error', { error: error.message });
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { pool, redisClient, dispatchQueue, dispatchWorker, heartbeatTimer };
}

if (require.main === module) {
  startWorker().catch((error) => {
    logger.error('Worker failed to start', { error: error.message });
    process.exit(1);
  });
}

module.exports = { startWorker };
