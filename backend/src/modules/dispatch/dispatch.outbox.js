'use strict';

const { OUTBOX_STATUS } = require('../../config/constants');
const { withTransaction } = require('../../config/postgres');
const { enqueueOutboxDispatchJob } = require('./dispatch.queues');
const logger = require('../../utils/logger');

async function publishOutboxEventFastPath({ pool, dispatchQueue, outboxId, orderId, payload = {} }) {
  if (!dispatchQueue || !outboxId) {
    return { published: false };
  }

  try {
    await enqueueOutboxDispatchJob({
      dispatchQueue,
      outboxId,
      orderId,
      payload,
    });

    await pool.query(
      `UPDATE dispatch_outbox
       SET status = $1,
           published_at = NOW(),
           last_error = NULL
       WHERE id = $2 AND status = $3`,
      [OUTBOX_STATUS.PUBLISHED, outboxId, OUTBOX_STATUS.PENDING]
    );

    return { published: true };
  } catch (error) {
    logger.warn('Fast-path dispatch enqueue failed; outbox relay will retry', {
      outboxId,
      orderId,
      error: error.message,
    });

    try {
      await pool.query(
        `UPDATE dispatch_outbox
         SET attempts = attempts + 1,
             last_error = $2,
             next_attempt_at = NOW() + (LEAST((attempts + 1) * 2, 30) || ' seconds')::interval
         WHERE id = $1 AND status = $3`,
        [outboxId, error.message, OUTBOX_STATUS.PENDING]
      );
    } catch (updateError) {
      logger.error('Failed to record outbox fast-path error', {
        outboxId,
        error: updateError.message,
      });
    }

    return { published: false, error: error.message };
  }
}

async function relayPendingOutboxEvents({ pool, dispatchQueue, batchSize = 20 }) {
  return withTransaction(pool, async (client) => {
    // FOR UPDATE SKIP LOCKED prevents multiple workers from claiming the same event concurrently.
    const claimed = await client.query(
      `SELECT id, event_type, order_id, payload, attempts
       FROM dispatch_outbox
       WHERE status = $1
         AND next_attempt_at <= NOW()
       ORDER BY next_attempt_at ASC, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED`,
      [OUTBOX_STATUS.PENDING, batchSize]
    );

    let publishedCount = 0;
    let failedCount = 0;

    for (const row of claimed.rows) {
      try {
        await enqueueOutboxDispatchJob({
          dispatchQueue,
          outboxId: row.id,
          orderId: row.order_id,
          payload: row.payload || {},
        });

        await client.query(
          `UPDATE dispatch_outbox
           SET status = $1,
               published_at = NOW(),
               last_error = NULL
           WHERE id = $2`,
          [OUTBOX_STATUS.PUBLISHED, row.id]
        );
        publishedCount += 1;
      } catch (error) {
        const nextAttempts = (row.attempts || 0) + 1;
        const backoffSeconds = Math.min(nextAttempts * 2, 30);

        await client.query(
          `UPDATE dispatch_outbox
           SET attempts = $2,
               last_error = $3,
               next_attempt_at = NOW() + ($4 || ' seconds')::interval
           WHERE id = $1`,
          [row.id, nextAttempts, error.message, String(backoffSeconds)]
        );
        failedCount += 1;

        logger.warn('Outbox relay failed to enqueue event', {
          outboxId: row.id,
          orderId: row.order_id,
          attempts: nextAttempts,
          error: error.message,
        });
      }
    }

    return {
      claimedCount: claimed.rowCount,
      publishedCount,
      failedCount,
    };
  });
}

module.exports = {
  publishOutboxEventFastPath,
  relayPendingOutboxEvents,
};
