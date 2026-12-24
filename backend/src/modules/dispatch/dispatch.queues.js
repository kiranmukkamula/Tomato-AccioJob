'use strict';

const { Queue } = require('bullmq');
const { QUEUE_NAMES } = require('../../config/constants');
const logger = require('../../utils/logger');

const JOB_NAMES = Object.freeze({
  DISPATCH_ORDER: 'dispatch-order',
  EXPIRE_OFFER: 'expire-offer',
});

function buildDispatchJobId(outboxId) {
  return `dispatch-outbox:${outboxId}`;
}

function buildExpireOfferJobId(offerId) {
  return `expire-offer:${offerId}`;
}

function createDispatchQueue({ connection }) {
  return new Queue(QUEUE_NAMES.DISPATCH, {
    connection,
    defaultJobOptions: {
      removeOnComplete: { count: 500 },
      removeOnFail: { count: 500 },
    },
  });
}

async function enqueueOutboxDispatchJob({ dispatchQueue, outboxId, orderId, payload = {} }) {
  const jobId = buildDispatchJobId(outboxId);
  const job = await dispatchQueue.add(
    JOB_NAMES.DISPATCH_ORDER,
    {
      outboxId: String(outboxId),
      orderId,
      attempt: payload.attempt || 1,
      excludedRiderIds: Array.isArray(payload.excludedRiderIds) ? payload.excludedRiderIds : [],
    },
    {
      jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
    }
  );
  return { jobId, job };
}

async function enqueueOfferExpiryJob({ dispatchQueue, offerId, orderId, riderId, delayMs }) {
  const jobId = buildExpireOfferJobId(offerId);
  const job = await dispatchQueue.add(
    JOB_NAMES.EXPIRE_OFFER,
    {
      offerId,
      orderId,
      riderId,
    },
    {
      jobId,
      delay: Math.max(0, delayMs),
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
    }
  );
  return { jobId, job };
}

async function cancelOfferExpiryJob({ dispatchQueue, offerId }) {
  if (!dispatchQueue || !offerId) return false;
  try {
    const job = await dispatchQueue.getJob(buildExpireOfferJobId(offerId));
    if (job) {
      await job.remove();
      return true;
    }
    return false;
  } catch (error) {
    // Best-effort cleanup: expiry handler is idempotent and will safely no-op.
    logger.warn('Failed to remove delayed offer expiry job', {
      offerId,
      error: error.message,
    });
    return false;
  }
}

module.exports = {
  JOB_NAMES,
  buildDispatchJobId,
  buildExpireOfferJobId,
  createDispatchQueue,
  enqueueOutboxDispatchJob,
  enqueueOfferExpiryJob,
  cancelOfferExpiryJob,
};
