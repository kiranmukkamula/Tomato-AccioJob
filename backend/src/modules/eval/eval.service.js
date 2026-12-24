'use strict';

const crypto = require('node:crypto');
const { USER_ROLES, REDIS_KEYS } = require('../../config/constants');
const { withTransaction } = require('../../config/postgres');
const { hashPassword, signAccessToken } = require('../auth/auth.service');
const { serviceUnavailable } = require('../../utils/errors');
const logger = require('../../utils/logger');

const REDIS_INIT_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 150;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function offsetCoordinate(baseLat, baseLng, index) {
  // Small deterministic spread (~50m to ~300m) around the requested coordinate
  const angle = (index * 2.399963) % (2 * Math.PI);
  const radiusDeg = 0.0005 + (index % 6) * 0.0004;
  return {
    lat: Number((baseLat + Math.sin(angle) * radiusDeg).toFixed(6)),
    lng: Number((baseLng + Math.cos(angle) * radiusDeg).toFixed(6)),
  };
}

function createEvalService({ pool, redisClient, env }) {
  async function initializeRidersInRedis(riders) {
    if (riders.length === 0) return;

    const nowMs = Date.now();
    const ttlSeconds = env.OFFLINE_TIMEOUT_SECONDS;
    let lastError = null;

    for (let attempt = 0; attempt <= REDIS_INIT_RETRIES; attempt += 1) {
      try {
        const pipeline = redisClient.pipeline();
        for (const rider of riders) {
          pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, rider.lng, rider.lat, rider.id);
          pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, rider.id);
          pipeline.set(REDIS_KEYS.riderOnlineKey(rider.id), '1', 'EX', ttlSeconds);
        }
        const results = await pipeline.exec();
        const commandError = results.find(([err]) => Boolean(err));
        if (commandError) {
          throw commandError[0];
        }
        return;
      } catch (error) {
        lastError = error;
        logger.warn('Eval Redis rider initialization attempt failed', {
          attempt: attempt + 1,
          error: error.message,
        });
        if (attempt < REDIS_INIT_RETRIES) {
          await sleep(RETRY_BASE_DELAY_MS * (attempt + 1));
        }
      }
    }

    throw lastError || new Error('Redis initialization failed');
  }

  async function compensateCreatedActors({ riderIds, restaurantIds, userIds }) {
    try {
      await withTransaction(pool, async (client) => {
        if (riderIds.length > 0) {
          await client.query('DELETE FROM riders WHERE id = ANY($1::uuid[])', [riderIds]);
        }
        if (restaurantIds.length > 0) {
          await client.query('DELETE FROM restaurants WHERE id = ANY($1::uuid[])', [restaurantIds]);
        }
        if (userIds.length > 0) {
          await client.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
        }
      });
      logger.warn('Compensated (deleted) eval actors after Redis initialization failure', {
        riders: riderIds.length,
        restaurants: restaurantIds.length,
        users: userIds.length,
      });
    } catch (cleanupError) {
      logger.error('Failed to delete eval actors during compensation; marking riders offline', {
        error: cleanupError.message,
        riderIds,
        restaurantIds,
        userIds,
      });
      if (riderIds.length > 0) {
        try {
          await pool.query('UPDATE riders SET is_online = FALSE WHERE id = ANY($1::uuid[])', [
            riderIds,
          ]);
        } catch (markError) {
          logger.error('Failed to mark uninitialized eval riders offline', {
            error: markError.message,
            riderIds,
          });
        }
      }
    }
  }

  async function createActors({ riders: riderCount, restaurants: restaurantCount, customers: customerCount, near, rider_capacity }) {
    const batchId = crypto.randomBytes(6).toString('hex');
    const sharedPasswordHash = await hashPassword(crypto.randomBytes(16).toString('hex'));

    // Step 1: Insert all actors in one authoritative PostgreSQL transaction and commit.
    const created = await withTransaction(pool, async (client) => {
      const createdRiders = [];
      const createdRestaurants = [];
      const createdCustomers = [];
      const createdUserIds = [];

      for (let i = 0; i < riderCount; i += 1) {
        const coords = offsetCoordinate(near.lat, near.lng, i);
        const email = `rider-${batchId}-${i}@eval.tomato.local`;
        const userResult = await client.query(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ($1, $2, $3, $4)
           RETURNING id, email`,
          [USER_ROLES.RIDER, `Eval Rider ${i + 1}`, email, sharedPasswordHash]
        );
        const user = userResult.rows[0];
        createdUserIds.push(user.id);

        const riderResult = await client.query(
          `INSERT INTO riders (user_id, capacity, active_load, pending_offers_count, is_online, last_seen_at, lat, lng)
           VALUES ($1, $2, 0, 0, TRUE, NOW(), $3, $4)
           RETURNING id, capacity, lat, lng`,
          [user.id, rider_capacity, coords.lat, coords.lng]
        );
        const rider = riderResult.rows[0];
        createdRiders.push({
          id: rider.id,
          userId: user.id,
          email: user.email,
          capacity: rider.capacity,
          lat: rider.lat,
          lng: rider.lng,
        });
      }

      for (let i = 0; i < restaurantCount; i += 1) {
        const coords = offsetCoordinate(near.lat, near.lng, i + riderCount);
        const email = `restaurant-${batchId}-${i}@eval.tomato.local`;
        const userResult = await client.query(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ($1, $2, $3, $4)
           RETURNING id, email`,
          [USER_ROLES.RESTAURANT, `Eval Restaurant ${i + 1}`, email, sharedPasswordHash]
        );
        const user = userResult.rows[0];
        createdUserIds.push(user.id);

        const restaurantResult = await client.query(
          `INSERT INTO restaurants (owner_user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [user.id, `Eval Restaurant ${i + 1}`, coords.lat, coords.lng]
        );
        createdRestaurants.push({
          id: restaurantResult.rows[0].id,
          userId: user.id,
          email: user.email,
        });
      }

      for (let i = 0; i < customerCount; i += 1) {
        const email = `customer-${batchId}-${i}@eval.tomato.local`;
        const userResult = await client.query(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ($1, $2, $3, $4)
           RETURNING id, email`,
          [USER_ROLES.CUSTOMER, `Eval Customer ${i + 1}`, email, sharedPasswordHash]
        );
        const user = userResult.rows[0];
        createdUserIds.push(user.id);
        createdCustomers.push({
          id: user.id,
          email: user.email,
        });
      }

      return { createdRiders, createdRestaurants, createdCustomers, createdUserIds };
    });

    // Step 2: Initialize riders in Redis GEO + online TTL with retry.
    // Never return credentials before Redis initialization succeeds.
    try {
      await initializeRidersInRedis(created.createdRiders);
    } catch (_redisError) {
      await compensateCreatedActors({
        riderIds: created.createdRiders.map((r) => r.id),
        restaurantIds: created.createdRestaurants.map((r) => r.id),
        userIds: created.createdUserIds,
      });
      throw serviceUnavailable(
        'Failed to initialize rider state in Redis; created actors were cleaned up',
        'REDIS_INIT_FAILED'
      );
    }

    // Step 3: Return exact contract shape with signed JWTs.
    return {
      riders: created.createdRiders.map((rider) => ({
        id: rider.id,
        capacity: rider.capacity,
        token: signAccessToken(
          {
            userId: rider.userId,
            role: USER_ROLES.RIDER,
            email: rider.email,
            riderId: rider.id,
          },
          env.JWT_SECRET
        ),
      })),
      restaurants: created.createdRestaurants.map((restaurant) => ({
        id: restaurant.id,
        token: signAccessToken(
          {
            userId: restaurant.userId,
            role: USER_ROLES.RESTAURANT,
            email: restaurant.email,
            restaurantId: restaurant.id,
          },
          env.JWT_SECRET
        ),
      })),
      customers: created.createdCustomers.map((customer) => ({
        id: customer.id,
        token: signAccessToken(
          {
            userId: customer.id,
            role: USER_ROLES.CUSTOMER,
            email: customer.email,
          },
          env.JWT_SECRET
        ),
      })),
    };
  }

  return { createActors };
}

module.exports = { createEvalService };
