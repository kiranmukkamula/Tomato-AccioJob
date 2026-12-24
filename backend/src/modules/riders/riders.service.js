'use strict';

const { USER_ROLES, REDIS_KEYS } = require('../../config/constants');
const { forbidden, notFound } = require('../../utils/errors');
const logger = require('../../utils/logger');

function resolvePingTimestampMs(rawTimestamp, nowMs = Date.now()) {
  if (rawTimestamp === undefined || rawTimestamp === null) {
    return nowMs;
  }
  const parsedMs = typeof rawTimestamp === 'number' ? rawTimestamp : Date.parse(rawTimestamp);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
    return nowMs;
  }
  // Never let a future client clock skew keep a rider online longer than allowed.
  return Math.min(parsedMs, nowMs);
}

function computeRemainingTtlSeconds(lastSeenMs, offlineTimeoutSeconds, nowMs = Date.now()) {
  const expiresAtMs = lastSeenMs + offlineTimeoutSeconds * 1000;
  return Math.ceil((expiresAtMs - nowMs) / 1000);
}

async function execPipelineChecked(pipeline) {
  const results = await pipeline.exec();
  if (!Array.isArray(results)) {
    throw new Error('Redis pipeline returned unexpected result');
  }
  const failed = results.find(([err]) => Boolean(err));
  if (failed) {
    throw failed[0];
  }
  return results;
}

function createRidersService({ pool, redisClient, env, onLocationUpdated }) {
  const offlineTimeoutSeconds = env.OFFLINE_TIMEOUT_SECONDS;

  async function updateRiderLocation({ riderId, lat, lng, timestamp, actor }) {
    if (actor.role !== USER_ROLES.ADMIN && (actor.role !== USER_ROLES.RIDER || actor.riderId !== riderId)) {
      throw forbidden('You can only update your own rider location', 'FORBIDDEN');
    }

    const nowMs = Date.now();
    const pingMs = resolvePingTimestampMs(timestamp, nowMs);
    const pingIso = new Date(pingMs).toISOString();
    const isFresh = nowMs - pingMs < offlineTimeoutSeconds * 1000;

    // PostgreSQL is authoritative; only apply update if ping is >= existing last_seen_at.
    const updateResult = await pool.query(
      `UPDATE riders
       SET lat = $2,
           lng = $3,
           last_seen_at = $4::timestamptz,
           is_online = CASE WHEN $5::boolean THEN TRUE ELSE is_online END,
           updated_at = NOW()
       WHERE id = $1
         AND (last_seen_at IS NULL OR last_seen_at <= $4::timestamptz)
       RETURNING id, lat, lng, is_online, last_seen_at,
                 EXTRACT(EPOCH FROM last_seen_at) * 1000 AS last_seen_ms`,
      [riderId, lat, lng, pingIso, isFresh]
    );

    if (updateResult.rowCount === 0) {
      const existingResult = await pool.query(
        `SELECT id, lat, lng, is_online, last_seen_at
         FROM riders
         WHERE id = $1`,
        [riderId]
      );
      if (existingResult.rowCount === 0) {
        throw notFound('Rider not found', 'RIDER_NOT_FOUND');
      }

      // Delayed/out-of-order ping arrived after a newer update; preserve newer state.
      const current = existingResult.rows[0];
      return {
        rider_id: current.id,
        lat: current.lat,
        lng: current.lng,
        is_online: current.is_online,
        last_seen_at: current.last_seen_at,
        redis_synced: false,
        ignored_stale: true,
      };
    }

    const updated = updateResult.rows[0];
    const lastSeenMs = Number(updated.last_seen_ms);
    const remainingTtlSeconds = computeRemainingTtlSeconds(lastSeenMs, offlineTimeoutSeconds, Date.now());
    let redisSynced = false;

    if (remainingTtlSeconds > 0 && updated.is_online) {
      try {
        const pipeline = redisClient.pipeline();
        pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, updated.lng, updated.lat, updated.id);
        pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, lastSeenMs, updated.id);
        pipeline.set(REDIS_KEYS.riderOnlineKey(updated.id), '1', 'EX', remainingTtlSeconds);
        await execPipelineChecked(pipeline);
        redisSynced = true;
      } catch (error) {
        // Do not fail the HTTP update; PostgreSQL already persisted the location.
        logger.warn('Failed to sync rider location to Redis; will rebuild on recovery', {
          riderId: updated.id,
          error: error.message,
        });
      }
    }

    if (typeof onLocationUpdated === 'function') {
      await onLocationUpdated({
        riderId: updated.id,
        lat: updated.lat,
        lng: updated.lng,
        isOnline: updated.is_online,
        lastSeenAt: updated.last_seen_at,
      });
    }

    return {
      rider_id: updated.id,
      lat: updated.lat,
      lng: updated.lng,
      is_online: updated.is_online,
      last_seen_at: updated.last_seen_at,
      redis_synced: redisSynced,
      ignored_stale: false,
    };
  }

  return { updateRiderLocation };
}

async function sweepOfflineRiders({ pool, redisClient, offlineTimeoutSeconds = 60 }) {
  const nowMs = Date.now();
  const cutoffMs = nowMs - offlineTimeoutSeconds * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  // 1. Mark genuinely stale riders offline in PostgreSQL (safe against concurrent fresh pings).
  const offlinePgResult = await pool.query(
    `UPDATE riders
     SET is_online = FALSE,
         updated_at = NOW()
     WHERE is_online = TRUE
       AND (last_seen_at IS NULL OR last_seen_at <= $1::timestamptz)
     RETURNING id`,
    [cutoffIso]
  );
  const confirmedOfflineIds = new Set(offlinePgResult.rows.map((row) => row.id));

  // 2. Check Redis ZSET for any stale entries (even if already marked offline in PG).
  let staleRedisIds = [];
  try {
    staleRedisIds = await redisClient.zrangebyscore(
      REDIS_KEYS.RIDERS_LAST_SEEN,
      '-inf',
      cutoffMs,
      'LIMIT',
      0,
      200
    );
  } catch (error) {
    logger.warn('Offline sweeper failed reading riders:last_seen from Redis', {
      error: error.message,
    });
    return { markedOfflineCount: confirmedOfflineIds.size, removedFromRedisCount: 0 };
  }

  // Re-verify Redis candidates against PostgreSQL so a fresh concurrent ping is never evicted.
  const extraIds = staleRedisIds.filter((id) => !confirmedOfflineIds.has(id));
  if (extraIds.length > 0) {
    const verifyResult = await pool.query(
      `SELECT id
       FROM riders
       WHERE id = ANY($1::uuid[])
         AND (is_online = FALSE OR last_seen_at IS NULL OR last_seen_at <= $2::timestamptz)`,
      [extraIds, cutoffIso]
    );
    for (const row of verifyResult.rows) {
      confirmedOfflineIds.add(row.id);
    }
  }

  const idsToRemove = Array.from(confirmedOfflineIds);
  if (idsToRemove.length === 0) {
    return { markedOfflineCount: 0, removedFromRedisCount: 0 };
  }

  try {
    const pipeline = redisClient.pipeline();
    pipeline.zrem(REDIS_KEYS.RIDERS_GEO, ...idsToRemove);
    pipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, ...idsToRemove);
    for (const id of idsToRemove) {
      pipeline.del(REDIS_KEYS.riderOnlineKey(id));
    }
    await execPipelineChecked(pipeline);
  } catch (error) {
    logger.warn('Offline sweeper failed removing stale riders from Redis', {
      count: idsToRemove.length,
      error: error.message,
    });
    return { markedOfflineCount: offlinePgResult.rowCount, removedFromRedisCount: 0 };
  }

  logger.info('Offline rider sweep completed', {
    markedOfflineCount: offlinePgResult.rowCount,
    removedFromRedisCount: idsToRemove.length,
  });

  return {
    markedOfflineCount: offlinePgResult.rowCount,
    removedFromRedisCount: idsToRemove.length,
  };
}

async function rebuildRiderGeoIndex({ pool, redisClient, offlineTimeoutSeconds = 60 }) {
  const nowMs = Date.now();
  const cutoffMs = nowMs - offlineTimeoutSeconds * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  // 1. Mark genuinely stale riders offline in PostgreSQL first.
  const staleResult = await pool.query(
    `UPDATE riders
     SET is_online = FALSE,
         updated_at = NOW()
     WHERE is_online = TRUE
       AND (last_seen_at IS NULL OR last_seen_at <= $1::timestamptz)
     RETURNING id`,
    [cutoffIso]
  );
  const staleIds = staleResult.rows.map((row) => row.id);

  // 2. Fetch fresh online riders with valid coordinates.
  const freshResult = await pool.query(
    `SELECT id, lat, lng,
            EXTRACT(EPOCH FROM last_seen_at) * 1000 AS last_seen_ms
     FROM riders
     WHERE is_online = TRUE
       AND last_seen_at > $1::timestamptz
       AND lat IS NOT NULL
       AND lng IS NOT NULL`,
    [cutoffIso]
  );

  const pipeline = redisClient.pipeline();
  let rebuiltCount = 0;

  // Remove any newly marked offline riders from Redis.
  if (staleIds.length > 0) {
    pipeline.zrem(REDIS_KEYS.RIDERS_GEO, ...staleIds);
    pipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, ...staleIds);
    for (const id of staleIds) {
      pipeline.del(REDIS_KEYS.riderOnlineKey(id));
    }
  }

  // Restore fresh online riders with exact remaining TTL (never reset to full 60s).
  for (const rider of freshResult.rows) {
    const lastSeenMs = Number(rider.last_seen_ms);
    const remainingTtlSeconds = computeRemainingTtlSeconds(lastSeenMs, offlineTimeoutSeconds, nowMs);
    if (remainingTtlSeconds <= 0) {
      continue;
    }
    pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, rider.lng, rider.lat, rider.id);
    pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, lastSeenMs, rider.id);
    pipeline.set(REDIS_KEYS.riderOnlineKey(rider.id), '1', 'EX', remainingTtlSeconds);
    rebuiltCount += 1;
  }

  if (staleIds.length > 0 || rebuiltCount > 0) {
    await execPipelineChecked(pipeline);
  }

  logger.info('Rebuilt rider Redis GEO index from PostgreSQL', {
    rebuiltCount,
    markedOfflineCount: staleIds.length,
  });

  return {
    rebuiltCount,
    markedOfflineCount: staleIds.length,
  };
}

module.exports = {
  createRidersService,
  sweepOfflineRiders,
  rebuildRiderGeoIndex,
  computeRemainingTtlSeconds,
  resolvePingTimestampMs,
};
