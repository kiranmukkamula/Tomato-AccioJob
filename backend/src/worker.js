'use strict';

const { loadEnv } = require('./config/env');
const { REDIS_KEYS } = require('./config/constants');
const { createPostgresPool, closePostgresPool } = require('./config/postgres');
const { createRedisClient, closeRedisClient } = require('./config/redis');
const logger = require('./utils/logger');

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

  await writeHeartbeat();
  const heartbeatTimer = setInterval(writeHeartbeat, env.WORKER_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  logger.info('Worker process started', {
    pid: process.pid,
    heartbeatIntervalMs: env.WORKER_HEARTBEAT_INTERVAL_MS,
    heartbeatTtlSeconds: env.WORKER_HEARTBEAT_TTL_SECONDS,
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Worker shutting down', { signal, pid: process.pid });

    clearInterval(heartbeatTimer);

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
      await Promise.allSettled([closeRedisClient(redisClient), closePostgresPool(pool)]);
      logger.info('Worker shutdown complete', { pid: process.pid });
      process.exit(0);
    } catch (error) {
      logger.error('Worker shutdown error', { error: error.message });
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { pool, redisClient, heartbeatTimer };
}

if (require.main === module) {
  startWorker().catch((error) => {
    logger.error('Worker failed to start', { error: error.message });
    process.exit(1);
  });
}

module.exports = { startWorker };
