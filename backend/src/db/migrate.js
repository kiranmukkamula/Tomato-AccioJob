'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadEnv } = require('../config/env');
const { MIGRATION_ADVISORY_LOCK_KEY } = require('../config/constants');
const { createPostgresPool, closePostgresPool } = require('../config/postgres');
const logger = require('../utils/logger');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function runMigrations({ connectionString }) {
  const pool = createPostgresPool({
    connectionString,
    max: 1,
    name: 'migrator',
  });

  // Hold the advisory lock on ONE dedicated connection for the entire migration run.
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    logger.info('Acquiring migration advisory lock', { lockKey: MIGRATION_ADVISORY_LOCK_KEY });
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedResult = await client.query('SELECT filename FROM schema_migrations');
    const appliedFiles = new Set(appliedResult.rows.map((row) => row.filename));

    const migrationFiles = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    for (const filename of migrationFiles) {
      if (appliedFiles.has(filename)) {
        logger.info('Skipping already applied migration', { filename });
        continue;
      }

      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
      logger.info('Applying migration', { filename });

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await client.query('COMMIT');
        logger.info('Migration applied successfully', { filename });
      } catch (migrationError) {
        await client.query('ROLLBACK');
        throw migrationError;
      }
    }
  } finally {
    if (lockAcquired) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        logger.info('Released migration advisory lock', { lockKey: MIGRATION_ADVISORY_LOCK_KEY });
      } catch (unlockError) {
        logger.error('Failed to release migration advisory lock', { error: unlockError.message });
      }
    }
    client.release();
    await closePostgresPool(pool);
  }
}

if (require.main === module) {
  const env = loadEnv();
  runMigrations({ connectionString: env.DATABASE_URL })
    .then(() => {
      logger.info('All migrations complete');
      process.exit(0);
    })
    .catch((error) => {
      logger.error('Migration failed', { error: error.message });
      process.exit(1);
    });
}

module.exports = { runMigrations };
