'use strict';

const { Pool } = require('pg');
const logger = require('../utils/logger');

function createPostgresPool({ connectionString, max, name = 'pg-pool' }) {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    application_name: `tomato-${name}`,
  });

  pool.on('error', (error) => {
    logger.error('Unexpected PostgreSQL pool error', {
      pool: name,
      error: error.message,
    });
  });

  return pool;
}

async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      logger.error('Failed to rollback PostgreSQL transaction', {
        error: rollbackError.message,
      });
    }
    throw error;
  } finally {
    client.release();
  }
}

async function checkPostgresHealth(pool, timeoutMs = 2500) {
  let timer;
  try {
    const queryPromise = pool.query('SELECT 1 AS ok');
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('PostgreSQL health check timed out')), timeoutMs);
    });
    await Promise.race([queryPromise, timeoutPromise]);
    return { status: 'ok' };
  } catch (error) {
    return { status: 'down', error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

async function closePostgresPool(pool) {
  if (!pool) return;
  await pool.end();
}

module.exports = {
  createPostgresPool,
  withTransaction,
  checkPostgresHealth,
  closePostgresPool,
};
