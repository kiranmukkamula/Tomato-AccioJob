'use strict';

const {
  ORDER_STATUS,
  OFFER_STATUS,
  OUTBOX_STATUS,
  USER_ROLES,
  REDIS_KEYS,
  DISPATCH_RULES,
} = require('../../config/constants');
const { withTransaction } = require('../../config/postgres');
const { conflict, forbidden, notFound } = require('../../utils/errors');
const logger = require('../../utils/logger');
const { getNextRetryPlan } = require('./dispatch.policy');
const { enqueueOfferExpiryJob, cancelOfferExpiryJob } = require('./dispatch.queues');
const { publishOutboxEventFastPath } = require('./dispatch.outbox');

async function findNearbyRiderCandidates({ redisClient, lng, lat, excludedRiderIds = [] }) {
  const excluded = new Set(excludedRiderIds);
  const seen = new Set();
  const candidates = [];

  for (const tier of DISPATCH_RULES.SEARCH_TIERS) {
    const results = await redisClient.geosearch(
      REDIS_KEYS.RIDERS_GEO,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      tier.radiusKm,
      'km',
      'ASC',
      'COUNT',
      tier.count
    );

    for (const riderId of results) {
      if (seen.has(riderId) || excluded.has(riderId)) {
        continue;
      }
      seen.add(riderId);
      candidates.push(riderId);
      if (candidates.length >= DISPATCH_RULES.MAX_CANDIDATE_ATTEMPTS) {
        return candidates;
      }
    }
  }

  return candidates;
}

function createDispatchService({ pool, redisClient, dispatchQueue, env, onOfferAccepted }) {
  const offerExpirySeconds = env.OFFER_EXPIRY_SECONDS;
  const offlineTimeoutSeconds = env.OFFLINE_TIMEOUT_SECONDS;

  async function scheduleRetryOutbox(client, { orderId, attempt, excludedRiderIds }) {
    const plan = getNextRetryPlan({ attempt, excludedRiderIds });
    if (!plan.shouldRetry) {
      return { scheduled: false, exhausted: true };
    }

    const outboxResult = await client.query(
      `INSERT INTO dispatch_outbox (event_type, order_id, payload, status, next_attempt_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW() + ($5 || ' seconds')::interval)
       RETURNING id`,
      [
        'ORDER_RETRY',
        orderId,
        JSON.stringify({
          attempt: plan.nextAttempt,
          excludedRiderIds: plan.nextExcludedRiderIds,
        }),
        OUTBOX_STATUS.PENDING,
        String(plan.delaySeconds),
      ]
    );

    return {
      scheduled: true,
      exhausted: false,
      outboxId: outboxResult.rows[0].id,
      nextAttempt: plan.nextAttempt,
      delaySeconds: plan.delaySeconds,
      nextExcludedRiderIds: plan.nextExcludedRiderIds,
    };
  }

  async function tryCreateOfferForRider({ orderId, riderId }) {
    const cutoffIso = new Date(Date.now() - offlineTimeoutSeconds * 1000).toISOString();
    const expiresAtIso = new Date(Date.now() + offerExpirySeconds * 1000).toISOString();

    return withTransaction(pool, async (client) => {
      // Canonical lock order: orders -> riders -> dispatch_offers
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderResult.rowCount === 0) {
        return { outcome: 'ORDER_NOT_FOUND' };
      }
      const order = orderResult.rows[0];
      if (order.status !== ORDER_STATUS.READY || order.rider_id !== null) {
        return { outcome: 'ORDER_NOT_READY' };
      }

      const existingOffer = await client.query(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = $2`,
        [orderId, OFFER_STATUS.PENDING]
      );
      if (existingOffer.rowCount > 0) {
        return { outcome: 'ALREADY_OFFERED', offerId: existingOffer.rows[0].id };
      }

      const riderResult = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
      if (riderResult.rowCount === 0) {
        return { outcome: 'RIDER_INELIGIBLE', reason: 'NOT_FOUND' };
      }
      const rider = riderResult.rows[0];

      const lastSeenMs = rider.last_seen_at ? new Date(rider.last_seen_at).getTime() : 0;
      const isFreshOnline = rider.is_online && lastSeenMs > Date.parse(cutoffIso);
      if (!isFreshOnline) {
        return { outcome: 'RIDER_INELIGIBLE', reason: 'OFFLINE' };
      }

      if (rider.active_load + rider.pending_offers_count >= rider.capacity) {
        return { outcome: 'RIDER_INELIGIBLE', reason: 'NO_CAPACITY' };
      }

      // Reserve capacity first (CHECK constraint enforces active_load + pending_offers_count <= capacity)
      await client.query(
        `UPDATE riders
         SET pending_offers_count = pending_offers_count + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [riderId]
      );

      let offerRow;
      try {
        const offerInsert = await client.query(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, $3, $4::timestamptz)
           RETURNING *`,
          [orderId, riderId, OFFER_STATUS.PENDING, expiresAtIso]
        );
        offerRow = offerInsert.rows[0];
      } catch (insertError) {
        // Unique index violation (uq_pending_offer_per_order): another worker won the race.
        if (insertError.code === '23505') {
          throw Object.assign(new Error('Offer already pending'), { isOfferRace: true });
        }
        throw insertError;
      }

      if (order.delay_reason === 'NO_RIDER_AVAILABLE') {
        await client.query(
          `UPDATE orders SET delay_reason = NULL, updated_at = NOW() WHERE id = $1`,
          [orderId]
        );
      }

      return {
        outcome: 'OFFER_CREATED',
        offer: offerRow,
      };
    }).catch((error) => {
      if (error.isOfferRace) {
        return { outcome: 'ALREADY_OFFERED' };
      }
      throw error;
    });
  }

  async function processDispatchJob({ orderId, attempt = 1, excludedRiderIds = [] }) {
    const orderInfoResult = await pool.query(
      `SELECT o.id, o.status, o.rider_id, r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId]
    );

    if (orderInfoResult.rowCount === 0) {
      return { status: 'ORDER_NOT_FOUND' };
    }
    const orderInfo = orderInfoResult.rows[0];

    if (orderInfo.status !== ORDER_STATUS.READY || orderInfo.rider_id !== null) {
      return { status: 'ORDER_NOT_READY' };
    }

    const pendingCheck = await pool.query(
      `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = $2`,
      [orderId, OFFER_STATUS.PENDING]
    );
    if (pendingCheck.rowCount > 0) {
      return { status: 'ALREADY_OFFERED', offerId: pendingCheck.rows[0].id };
    }

    const candidates = await findNearbyRiderCandidates({
      redisClient,
      lng: orderInfo.restaurant_lng,
      lat: orderInfo.restaurant_lat,
      excludedRiderIds,
    });

    for (const riderId of candidates) {
      const attemptResult = await tryCreateOfferForRider({ orderId, riderId });
      if (attemptResult.outcome === 'OFFER_CREATED') {
        const offer = attemptResult.offer;

        if (dispatchQueue) {
          try {
            await enqueueOfferExpiryJob({
              dispatchQueue,
              offerId: offer.id,
              orderId,
              riderId,
              delayMs: offerExpirySeconds * 1000,
            });
          } catch (queueError) {
            logger.warn('Failed to enqueue delayed offer expiry job; boot recovery will catch it', {
              offerId: offer.id,
              orderId,
              error: queueError.message,
            });
          }
        }

        return {
          status: 'OFFER_CREATED',
          offerId: offer.id,
          orderId,
          riderId,
          expiresAt: offer.expires_at,
        };
      }

      if (
        attemptResult.outcome === 'ALREADY_OFFERED' ||
        attemptResult.outcome === 'ORDER_NOT_READY' ||
        attemptResult.outcome === 'ORDER_NOT_FOUND'
      ) {
        return { status: attemptResult.outcome };
      }
    }

    // No eligible rider found: record delay_reason and schedule bounded retry via outbox.
    const retryInfo = await withTransaction(pool, async (client) => {
      const orderLock = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderLock.rowCount === 0) return { scheduled: false, reason: 'ORDER_NOT_FOUND' };
      const order = orderLock.rows[0];
      if (order.status !== ORDER_STATUS.READY || order.rider_id !== null) {
        return { scheduled: false, reason: 'ORDER_NOT_READY' };
      }

      const activeOffer = await client.query(
        `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = $2`,
        [orderId, OFFER_STATUS.PENDING]
      );
      if (activeOffer.rowCount > 0) {
        return { scheduled: false, reason: 'ALREADY_OFFERED' };
      }

      await client.query(
        `UPDATE orders
         SET delay_reason = 'NO_RIDER_AVAILABLE',
             updated_at = NOW()
         WHERE id = $1`,
        [orderId]
      );

      // Avoid duplicating an already-pending retry outbox row for this order
      const existingRetry = await client.query(
        `SELECT id FROM dispatch_outbox
         WHERE order_id = $1 AND status = $2 AND event_type = 'ORDER_RETRY'
         LIMIT 1`,
        [orderId, OUTBOX_STATUS.PENDING]
      );
      if (existingRetry.rowCount > 0) {
        return { scheduled: false, reason: 'RETRY_ALREADY_PENDING', outboxId: existingRetry.rows[0].id };
      }

      return scheduleRetryOutbox(client, { orderId, attempt, excludedRiderIds });
    });

    return {
      status: 'NO_RIDER_AVAILABLE',
      orderId,
      attempt,
      retry: retryInfo,
    };
  }

  async function expireOfferInTransaction(client, { offerId, order, riderId, excludedRiderIds = [] }) {
    const expiredUpdate = await client.query(
      `UPDATE dispatch_offers
       SET status = $1,
           resolved_at = NOW()
       WHERE id = $2 AND status = $3
       RETURNING id, order_id, rider_id`,
      [OFFER_STATUS.EXPIRED, offerId, OFFER_STATUS.PENDING]
    );

    if (expiredUpdate.rowCount !== 1) {
      return { expired: false };
    }

    // Release reserved capacity exactly once.
    await client.query(
      `UPDATE riders
       SET pending_offers_count = pending_offers_count - 1,
           updated_at = NOW()
       WHERE id = $1 AND pending_offers_count > 0`,
      [riderId]
    );

    let retryOutboxId = null;
    let nextExcluded = Array.from(new Set([...excludedRiderIds, riderId]));

    if (order && order.status === ORDER_STATUS.READY && order.rider_id === null) {
      const retryOutbox = await client.query(
        `INSERT INTO dispatch_outbox (event_type, order_id, payload, status, next_attempt_at)
         VALUES ($1, $2, $3::jsonb, $4, NOW())
         RETURNING id`,
        [
          'ORDER_RETRY',
          order.id,
          JSON.stringify({ attempt: 1, excludedRiderIds: nextExcluded }),
          OUTBOX_STATUS.PENDING,
        ]
      );
      retryOutboxId = retryOutbox.rows[0].id;
    }

    return {
      expired: true,
      offerId,
      orderId: order ? order.id : expiredUpdate.rows[0].order_id,
      riderId,
      retryOutboxId,
      excludedRiderIds: nextExcluded,
    };
  }

  async function expireOffer({ offerId }) {
    const lookup = await pool.query(
      `SELECT id, order_id, rider_id, status FROM dispatch_offers WHERE id = $1`,
      [offerId]
    );
    if (lookup.rowCount === 0) {
      return { status: 'NOT_FOUND' };
    }
    const { order_id: orderId, rider_id: riderId } = lookup.rows[0];

    const result = await withTransaction(pool, async (client) => {
      // Canonical lock order: orders -> riders -> dispatch_offers
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const order = orderResult.rows[0] || null;
      await client.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
      const offerResult = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);

      if (offerResult.rowCount === 0 || offerResult.rows[0].status !== OFFER_STATUS.PENDING) {
        return { expired: false };
      }

      // Collect previously expired/rejected riders for this order so we move to the next candidate
      const prevOffers = await client.query(
        `SELECT DISTINCT rider_id FROM dispatch_offers
         WHERE order_id = $1 AND status IN ($2, $3)`,
        [orderId, OFFER_STATUS.EXPIRED, OFFER_STATUS.REJECTED]
      );
      const excludedRiderIds = prevOffers.rows.map((r) => r.rider_id);

      return expireOfferInTransaction(client, {
        offerId,
        order,
        riderId,
        excludedRiderIds,
      });
    });

    if (!result.expired) {
      return { status: 'NO_OP', offerId };
    }

    if (result.retryOutboxId && dispatchQueue) {
      await publishOutboxEventFastPath({
        pool,
        dispatchQueue,
        outboxId: result.retryOutboxId,
        orderId: result.orderId,
        payload: { attempt: 1, excludedRiderIds: result.excludedRiderIds },
      });
    }

    return { status: 'EXPIRED', ...result };
  }

  async function acceptOffer({ offerId, riderId, actor }) {
    if (actor.role !== USER_ROLES.ADMIN && (actor.role !== USER_ROLES.RIDER || actor.riderId !== riderId)) {
      throw forbidden('You can only accept your own offers', 'FORBIDDEN');
    }

    const lookup = await pool.query(
      `SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = $1`,
      [offerId]
    );
    if (lookup.rowCount === 0) {
      throw notFound('Offer not found', 'OFFER_NOT_FOUND');
    }
    const { order_id: orderId, rider_id: offerRiderId } = lookup.rows[0];
    if (offerRiderId !== riderId) {
      throw forbidden('You cannot accept an offer belonging to another rider', 'FORBIDDEN');
    }

    const txOutcome = await withTransaction(pool, async (client) => {
      // Canonical lock order: orders -> riders -> dispatch_offers
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderResult.rowCount === 0) {
        throw notFound('Order not found', 'ORDER_NOT_FOUND');
      }
      const order = orderResult.rows[0];

      await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [riderId]);
      const offerResult = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);
      if (offerResult.rowCount === 0) {
        throw notFound('Offer not found', 'OFFER_NOT_FOUND');
      }
      const offer = offerResult.rows[0];

      if (offer.status !== OFFER_STATUS.PENDING) {
        if (offer.status === OFFER_STATUS.EXPIRED) {
          throw conflict('Offer has expired', 'OFFER_EXPIRED');
        }
        throw conflict(`Offer is no longer pending (status: ${offer.status})`, 'OFFER_NOT_PENDING');
      }

      // Late acceptance: execute normal expiry cleanup immediately inside this transaction.
      if (new Date(offer.expires_at).getTime() <= Date.now()) {
        const prevOffers = await client.query(
          `SELECT DISTINCT rider_id FROM dispatch_offers
           WHERE order_id = $1 AND status IN ($2, $3)`,
          [orderId, OFFER_STATUS.EXPIRED, OFFER_STATUS.REJECTED]
        );
        const expiry = await expireOfferInTransaction(client, {
          offerId,
          order,
          riderId,
          excludedRiderIds: prevOffers.rows.map((r) => r.rider_id),
        });
        return { kind: 'EXPIRED_ON_ACCEPT', expiry };
      }

      if (order.status !== ORDER_STATUS.READY || order.rider_id !== null) {
        throw conflict('Order is no longer available for assignment', 'ORDER_NOT_ASSIGNABLE');
      }

      const offerAccept = await client.query(
        `UPDATE dispatch_offers
         SET status = $1,
             resolved_at = NOW()
         WHERE id = $2 AND status = $3
         RETURNING id`,
        [OFFER_STATUS.ACCEPTED, offerId, OFFER_STATUS.PENDING]
      );
      if (offerAccept.rowCount !== 1) {
        throw conflict('Offer was already resolved concurrently', 'OFFER_NOT_PENDING');
      }

      const orderAssign = await client.query(
        `UPDATE orders
         SET rider_id = $1,
             assigned_at = NOW(),
             delay_reason = NULL,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $2 AND status = $3 AND rider_id IS NULL
         RETURNING *`,
        [riderId, orderId, ORDER_STATUS.READY]
      );
      if (orderAssign.rowCount !== 1) {
        throw conflict('Order was already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
      }

      // Convert pending reservation into active load
      const riderUpdate = await client.query(
        `UPDATE riders
         SET pending_offers_count = pending_offers_count - 1,
             active_load = active_load + 1,
             updated_at = NOW()
         WHERE id = $1 AND pending_offers_count > 0
         RETURNING id, capacity, active_load, pending_offers_count`,
        [riderId]
      );

      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, note)
         VALUES ($1, $2, $3, $4, $5)`,
        [orderId, ORDER_STATUS.READY, ORDER_STATUS.READY, actor.id, `Rider ${riderId} accepted offer ${offerId}`]
      );

      return {
        kind: 'ACCEPTED',
        order: orderAssign.rows[0],
        rider: riderUpdate.rows[0],
      };
    });

    if (txOutcome.kind === 'EXPIRED_ON_ACCEPT') {
      await cancelOfferExpiryJob({ dispatchQueue, offerId });
      if (txOutcome.expiry.retryOutboxId && dispatchQueue) {
        await publishOutboxEventFastPath({
          pool,
          dispatchQueue,
          outboxId: txOutcome.expiry.retryOutboxId,
          orderId,
          payload: { attempt: 1, excludedRiderIds: txOutcome.expiry.excludedRiderIds },
        });
      }
      throw conflict('Offer has expired and has been released for redispatch', 'OFFER_EXPIRED');
    }

    await cancelOfferExpiryJob({ dispatchQueue, offerId });

    if (typeof onOfferAccepted === 'function') {
      await onOfferAccepted({
        orderId,
        riderId,
        offerId,
        order: txOutcome.order,
      });
    }

    return {
      offer_id: offerId,
      order_id: orderId,
      rider_id: riderId,
      status: OFFER_STATUS.ACCEPTED,
      order: {
        id: txOutcome.order.id,
        status: txOutcome.order.status,
        total: Number(txOutcome.order.total),
        rider_id: txOutcome.order.rider_id,
      },
    };
  }

  async function getRiderPendingOffers({ riderId, actor }) {
    if (actor.role !== USER_ROLES.ADMIN && (actor.role !== USER_ROLES.RIDER || actor.riderId !== riderId)) {
      throw forbidden('You can only view your own offers', 'FORBIDDEN');
    }

    const result = await pool.query(
      `SELECT id AS offer_id, order_id
       FROM dispatch_offers
       WHERE rider_id = $1
         AND status = $2
         AND expires_at > NOW()
       ORDER BY created_at ASC`,
      [riderId, OFFER_STATUS.PENDING]
    );

    return {
      offers: result.rows.map((row) => ({
        offer_id: row.offer_id,
        order_id: row.order_id,
      })),
    };
  }

  async function recoverOverdueOffers() {
    const overdue = await pool.query(
      `SELECT id
       FROM dispatch_offers
       WHERE status = $1
         AND expires_at <= NOW()
       ORDER BY expires_at ASC
       LIMIT 100`,
      [OFFER_STATUS.PENDING]
    );

    let expiredCount = 0;
    for (const row of overdue.rows) {
      const outcome = await expireOffer({ offerId: row.id });
      if (outcome.status === 'EXPIRED') {
        expiredCount += 1;
      }
    }

    return { checkedCount: overdue.rowCount, expiredCount };
  }

  return {
    processDispatchJob,
    expireOffer,
    acceptOffer,
    getRiderPendingOffers,
    recoverOverdueOffers,
  };
}

module.exports = {
  createDispatchService,
  findNearbyRiderCandidates,
};
