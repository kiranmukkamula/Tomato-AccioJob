'use strict';

const express = require('express');
const { REDIS_KEYS } = require('../../config/constants');
const { checkPostgresHealth } = require('../../config/postgres');
const { checkRedisHealth } = require('../../config/redis');

async function checkWorkerHealth(redisClient, maxAgeMs) {
  try {
    const raw = await redisClient.get(REDIS_KEYS.WORKER_HEARTBEAT);
    if (!raw) {
      return { status: 'down', error: 'Worker heartbeat missing' };
    }
    const heartbeat = JSON.parse(raw);
    const lastBeatMs = Date.parse(heartbeat.lastBeatAt);
    if (!Number.isFinite(lastBeatMs)) {
      return { status: 'down', error: 'Worker heartbeat timestamp invalid' };
    }
    const ageMs = Date.now() - lastBeatMs;
    if (ageMs > maxAgeMs) {
      return { status: 'down', error: `Worker heartbeat stale (${ageMs}ms old)`, ageMs };
    }
    return {
      status: 'ok',
      pid: heartbeat.pid,
      ageMs,
    };
  } catch (error) {
    return { status: 'down', error: error.message };
  }
}

function createHealthRouter({ pool, redisClient, env }) {
  const router = express.Router();
  const maxHeartbeatAgeMs = env.WORKER_HEARTBEAT_TTL_SECONDS * 1000;

  // Liveness: confirms the API HTTP process is alive.
  router.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'api',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // Readiness: distinguishes API, PostgreSQL, Redis, and Worker availability.
  router.get('/health/ready', async (_req, res) => {
    const [postgres, redis, worker] = await Promise.all([
      checkPostgresHealth(pool),
      checkRedisHealth(redisClient),
      checkWorkerHealth(redisClient, maxHeartbeatAgeMs),
    ]);

    const checks = {
      api: { status: 'ok' },
      postgres,
      redis,
      worker,
    };

    const allHealthy = Object.values(checks).every((check) => check.status === 'ok');

    res.status(allHealthy ? 200 : 503).json({
      status: allHealthy ? 'ok' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    });
  });

  return router;
}

module.exports = { createHealthRouter, checkWorkerHealth };
