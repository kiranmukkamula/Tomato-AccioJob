'use strict';

const Redis = require('ioredis');
const logger = require('../utils/logger');

/**
 * Creates an ioredis client configured for Railway's private network.
 * family: 0 enables dual-stack (IPv4/IPv6) DNS resolution for *.railway.internal.
 */
function createRedisClient({ url, name = 'redis-client', forBullMQ = false }) {
  const client = new Redis(url, {
    family: 0,
    maxRetriesPerRequest: forBullMQ ? null : 3,
    enableReadyCheck: !forBullMQ,
    connectTimeout: 5000,
    lazyConnect: false,
    retryStrategy: (attempt) => Math.min(attempt * 200, 3000),
  });

  client.on('connect', () => {
    logger.info('Redis connected', { client: name });
  });

  client.on('error', (error) => {
    logger.error('Redis error', { client: name, error: error.message });
  });

  return client;
}

async function checkRedisHealth(client, timeoutMs = 2500) {
  let timer;
  try {
    const pingPromise = client.ping();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis health check timed out')), timeoutMs);
    });
    const response = await Promise.race([pingPromise, timeoutPromise]);
    return response === 'PONG'
      ? { status: 'ok' }
      : { status: 'down', error: `Unexpected PING response: ${response}` };
  } catch (error) {
    return { status: 'down', error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

async function closeRedisClient(client) {
  if (!client) return;
  try {
    if (client.status === 'ready' || client.status === 'connect') {
      await client.quit();
    } else {
      client.disconnect();
    }
  } catch (error) {
    logger.warn('Redis quit failed, forcing disconnect', { error: error.message });
    client.disconnect();
  }
}

module.exports = {
  createRedisClient,
  checkRedisHealth,
  closeRedisClient,
};
