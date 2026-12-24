'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { USER_ROLES } = require('../../config/constants');
const { withTransaction } = require('../../config/postgres');
const { conflict, unauthorized, badRequest } = require('../../utils/errors');

const BCRYPT_ROUNDS = 10;
const TOKEN_EXPIRY = '24h';

async function hashPassword(plainPassword) {
  return bcrypt.hash(plainPassword, BCRYPT_ROUNDS);
}

async function verifyPassword(plainPassword, passwordHash) {
  return bcrypt.compare(plainPassword, passwordHash);
}

function signAccessToken({ userId, role, email, riderId = null, restaurantId = null }, jwtSecret) {
  const payload = {
    sub: userId,
    role,
    email,
  };
  if (riderId) payload.riderId = riderId;
  if (restaurantId) payload.restaurantId = restaurantId;

  return jwt.sign(payload, jwtSecret, { expiresIn: TOKEN_EXPIRY });
}

function createAuthService({ pool, jwtSecret }) {
  async function registerUser(input) {
    if (input.role === USER_ROLES.RESTAURANT && (input.lat === undefined || input.lng === undefined)) {
      throw badRequest('Restaurant registration requires lat and lng coordinates', 'MISSING_COORDINATES');
    }

    const passwordHash = await hashPassword(input.password);

    const created = await withTransaction(pool, async (client) => {
      const existing = await client.query('SELECT id FROM users WHERE email = $1', [input.email]);
      if (existing.rowCount > 0) {
        throw conflict('An account with this email already exists', 'EMAIL_EXISTS');
      }

      const userResult = await client.query(
        `INSERT INTO users (role, name, email, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING id, role, name, email, created_at`,
        [input.role, input.name, input.email, passwordHash]
      );
      const user = userResult.rows[0];

      let rider = null;
      let restaurant = null;

      if (input.role === USER_ROLES.RIDER) {
        const capacity = input.capacity || 2;
        const riderResult = await client.query(
          `INSERT INTO riders (user_id, capacity, lat, lng, is_online)
           VALUES ($1, $2, $3, $4, FALSE)
           RETURNING id, capacity, active_load, pending_offers_count, is_online`,
          [user.id, capacity, input.lat ?? null, input.lng ?? null]
        );
        rider = riderResult.rows[0];
      }

      if (input.role === USER_ROLES.RESTAURANT) {
        const restaurantResult = await client.query(
          `INSERT INTO restaurants (owner_user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, lat, lng`,
          [user.id, input.restaurantName || input.name, input.lat, input.lng]
        );
        restaurant = restaurantResult.rows[0];
      }

      return { user, rider, restaurant };
    });

    const token = signAccessToken(
      {
        userId: created.user.id,
        role: created.user.role,
        email: created.user.email,
        riderId: created.rider ? created.rider.id : null,
        restaurantId: created.restaurant ? created.restaurant.id : null,
      },
      jwtSecret
    );

    return {
      user: created.user,
      rider: created.rider,
      restaurant: created.restaurant,
      token,
    };
  }

  async function loginUser({ email, password }) {
    const userResult = await pool.query(
      `SELECT id, role, name, email, password_hash, created_at
       FROM users
       WHERE email = $1`,
      [email]
    );

    if (userResult.rowCount === 0) {
      throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const userRow = userResult.rows[0];
    const passwordValid = await verifyPassword(password, userRow.password_hash);
    if (!passwordValid) {
      throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    let riderId = null;
    let restaurantId = null;

    if (userRow.role === USER_ROLES.RIDER) {
      const riderResult = await pool.query('SELECT id FROM riders WHERE user_id = $1 LIMIT 1', [userRow.id]);
      if (riderResult.rowCount > 0) riderId = riderResult.rows[0].id;
    } else if (userRow.role === USER_ROLES.RESTAURANT) {
      const restaurantResult = await pool.query(
        'SELECT id FROM restaurants WHERE owner_user_id = $1 LIMIT 1',
        [userRow.id]
      );
      if (restaurantResult.rowCount > 0) restaurantId = restaurantResult.rows[0].id;
    }

    const token = signAccessToken(
      {
        userId: userRow.id,
        role: userRow.role,
        email: userRow.email,
        riderId,
        restaurantId,
      },
      jwtSecret
    );

    return {
      user: {
        id: userRow.id,
        role: userRow.role,
        name: userRow.name,
        email: userRow.email,
        riderId,
        restaurantId,
        created_at: userRow.created_at,
      },
      token,
    };
  }

  return { registerUser, loginUser };
}

module.exports = {
  createAuthService,
  hashPassword,
  verifyPassword,
  signAccessToken,
};
