'use strict';

const { ORDER_STATUS, PAYMENT_STATUS, USER_ROLES } = require('../../config/constants');
const { forbidden, notFound } = require('../../utils/errors');
const { calculateOrderEta, DEFAULT_SPEED_KMH } = require('../tracking/eta');

const DELAY_CATEGORIES = Object.freeze({
  RESTAURANT_PREPARATION_DELAY: 'RESTAURANT_PREPARATION_DELAY',
  NO_RIDER_AVAILABLE: 'NO_RIDER_AVAILABLE',
  RIDER_ASSIGNMENT_DELAY: 'RIDER_ASSIGNMENT_DELAY',
  RIDER_TRAVEL_DELAY: 'RIDER_TRAVEL_DELAY',
  PAYMENT_DELAY: 'PAYMENT_DELAY',
  UNKNOWN: 'UNKNOWN',
});

// Thresholds (seconds) used for evidence-based delay classification
const THRESHOLDS = Object.freeze({
  PAYMENT_SECONDS: 300, // 5 min unpaid
  PREP_SECONDS: 1200, // 20 min preparing
  ASSIGNMENT_SECONDS: 120, // 2 min waiting for rider after READY
  PICKUP_WAIT_SECONDS: 900, // 15 min assigned rider waiting for pickup
  TRAVEL_SECONDS: 2100, // 35 min after PICKED_UP
});

function elapsedSeconds(timestamp, nowMs) {
  if (!timestamp) return 0;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.round((nowMs - ms) / 1000));
}

function classifyDelay({ order, offerStats = {}, paymentCount = 0, nowMs = Date.now() }) {
  const evidence = [];

  if (order.status === ORDER_STATUS.DELIVERED || order.status === ORDER_STATUS.CANCELLED) {
    return {
      category: DELAY_CATEGORIES.UNKNOWN,
      delayed: false,
      reason: `Order is already ${order.status}`,
      evidence,
    };
  }

  // 1. Payment pending delay
  if (order.status === ORDER_STATUS.PLACED && order.payment_status === PAYMENT_STATUS.UNPAID) {
    const unpaidSec = elapsedSeconds(order.placed_at, nowMs);
    if (unpaidSec >= THRESHOLDS.PAYMENT_SECONDS) {
      evidence.push(`Order has remained UNPAID for ${Math.round(unpaidSec / 60)} minutes (payment events: ${paymentCount}).`);
      return {
        category: DELAY_CATEGORIES.PAYMENT_DELAY,
        delayed: true,
        reason: 'Payment has not succeeded yet.',
        evidence,
      };
    }
  }

  // 2. Explicit no-rider-available flag from dispatch engine
  if (order.status === ORDER_STATUS.READY && !order.rider_id && order.delay_reason === 'NO_RIDER_AVAILABLE') {
    evidence.push('Dispatch recorded delay_reason=NO_RIDER_AVAILABLE with no assigned rider.');
    return {
      category: DELAY_CATEGORIES.NO_RIDER_AVAILABLE,
      delayed: true,
      reason: 'No eligible rider was available nearby during dispatch.',
      evidence,
    };
  }

  // 3. Rider assignment delay after READY
  if (order.status === ORDER_STATUS.READY && !order.rider_id) {
    const readyWaitSec = elapsedSeconds(order.ready_at, nowMs);
    const expiredOffers = Number(offerStats.expired_count || 0);
    const rejectedOffers = Number(offerStats.rejected_count || 0);

    if (expiredOffers > 0 || rejectedOffers > 0 || readyWaitSec >= THRESHOLDS.ASSIGNMENT_SECONDS) {
      if (expiredOffers > 0) evidence.push(`${expiredOffers} rider offer(s) expired without acceptance.`);
      if (rejectedOffers > 0) evidence.push(`${rejectedOffers} rider offer(s) were rejected.`);
      if (readyWaitSec >= THRESHOLDS.ASSIGNMENT_SECONDS) {
        evidence.push(`Order has been READY for ${Math.round(readyWaitSec / 60)} minutes without an assigned rider.`);
      }
      return {
        category: DELAY_CATEGORIES.RIDER_ASSIGNMENT_DELAY,
        delayed: true,
        reason: 'Still matching the order with an available rider.',
        evidence,
      };
    }
  }

  // 4. Restaurant preparation delay
  if (order.status === ORDER_STATUS.ACCEPTED) {
    const prepSec = elapsedSeconds(order.accepted_at, nowMs);
    if (prepSec >= THRESHOLDS.PREP_SECONDS) {
      evidence.push(`Order has been in ACCEPTED status (preparing) for ${Math.round(prepSec / 60)} minutes.`);
      return {
        category: DELAY_CATEGORIES.RESTAURANT_PREPARATION_DELAY,
        delayed: true,
        reason: 'Restaurant preparation is taking longer than expected.',
        evidence,
      };
    }
  }

  // 5. Rider travel / pickup delay
  if (order.status === ORDER_STATUS.READY && order.rider_id) {
    const pickupWaitSec = elapsedSeconds(order.assigned_at, nowMs);
    if (pickupWaitSec >= THRESHOLDS.PICKUP_WAIT_SECONDS) {
      evidence.push(`Rider has been assigned for ${Math.round(pickupWaitSec / 60)} minutes and pickup is still pending.`);
      return {
        category: DELAY_CATEGORIES.RIDER_TRAVEL_DELAY,
        delayed: true,
        reason: 'Rider pickup/travel is taking longer than expected.',
        evidence,
      };
    }
  }

  if (order.status === ORDER_STATUS.PICKED_UP) {
    const travelSec = elapsedSeconds(order.picked_up_at, nowMs);
    if (travelSec >= THRESHOLDS.TRAVEL_SECONDS) {
      evidence.push(`Order has been in transit (PICKED_UP) for ${Math.round(travelSec / 60)} minutes.`);
      return {
        category: DELAY_CATEGORIES.RIDER_TRAVEL_DELAY,
        delayed: true,
        reason: 'Rider travel time is longer than expected.',
        evidence,
      };
    }
  }

  // No supporting delay evidence found.
  return {
    category: DELAY_CATEGORIES.UNKNOWN,
    delayed: false,
    reason: 'No delay evidence found in current order records.',
    evidence: [],
  };
}

function createSupportTools({ pool, speedKmh = DEFAULT_SPEED_KMH }) {
  function assertOwnership(order, actor) {
    if (actor.role !== USER_ROLES.ADMIN && order.customer_id !== actor.id) {
      throw forbidden('You can only ask support about your own orders', 'FORBIDDEN');
    }
  }

  async function loadAuthorizedOrderRow(orderId, actor) {
    const result = await pool.query(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id,
              o.status, o.payment_status, o.total, o.delivery_lat, o.delivery_lng,
              o.delay_reason, o.placed_at, o.accepted_at, o.ready_at,
              o.assigned_at, o.picked_up_at, o.delivered_at, o.cancelled_at,
              o.updated_at,
              r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
              rd.lat AS rider_lat, rd.lng AS rider_lng,
              rd.is_online AS rider_is_online, rd.last_seen_at AS rider_last_seen_at
       FROM orders o
       LEFT JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN riders rd ON rd.id = o.rider_id
       WHERE o.id = $1`,
      [orderId]
    );
    if (result.rowCount === 0) {
      throw notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const row = result.rows[0];
    assertOwnership(row, actor);
    return row;
  }

  async function get_order_details(orderId, actor) {
    const row = await loadAuthorizedOrderRow(orderId, actor);
    return {
      order_id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      total: Number(row.total),
      restaurant_name: row.restaurant_name || null,
      rider_assigned: Boolean(row.rider_id),
      rider_id: row.rider_id,
      delay_reason: row.delay_reason,
      timestamps: {
        placed_at: row.placed_at,
        accepted_at: row.accepted_at,
        ready_at: row.ready_at,
        assigned_at: row.assigned_at,
        picked_up_at: row.picked_up_at,
        delivered_at: row.delivered_at,
        cancelled_at: row.cancelled_at,
        updated_at: row.updated_at,
      },
    };
  }

  async function get_rider_location(orderId, actor) {
    const row = await loadAuthorizedOrderRow(orderId, actor);
    const hasCoords =
      row.rider_id &&
      typeof row.rider_lat === 'number' &&
      Number.isFinite(row.rider_lat) &&
      typeof row.rider_lng === 'number' &&
      Number.isFinite(row.rider_lng);

    const rider = row.rider_id
      ? {
          id: row.rider_id,
          lat: hasCoords ? row.rider_lat : null,
          lng: hasCoords ? row.rider_lng : null,
          is_online: row.rider_is_online,
          last_seen_at: row.rider_last_seen_at,
        }
      : null;

    const eta = calculateOrderEta({
      order: row,
      restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
      rider,
      speedKmh,
    });

    return {
      rider_assigned: Boolean(row.rider_id),
      rider_id: row.rider_id,
      location_available: Boolean(hasCoords),
      location: hasCoords
        ? {
            lat: row.rider_lat,
            lng: row.rider_lng,
            is_online: row.rider_is_online,
            last_seen_at: row.rider_last_seen_at,
          }
        : null,
      eta,
    };
  }

  async function get_order_timeline(orderId, actor) {
    await loadAuthorizedOrderRow(orderId, actor);
    const historyResult = await pool.query(
      `SELECT from_status, to_status, note, created_at
       FROM order_status_history
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [orderId]
    );
    return {
      order_id: orderId,
      events: historyResult.rows.map((h) => ({
        from_status: h.from_status,
        to_status: h.to_status,
        note: h.note || null,
        at: h.created_at,
      })),
    };
  }

  async function get_delay_reason(orderId, actor) {
    const row = await loadAuthorizedOrderRow(orderId, actor);

    const offerStatsResult = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired_count,
         COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_count,
         COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count
       FROM dispatch_offers
       WHERE order_id = $1`,
      [orderId]
    );
    const offerStats = offerStatsResult.rows[0] || {
      expired_count: 0,
      rejected_count: 0,
      pending_count: 0,
    };

    const paymentResult = await pool.query(
      `SELECT COUNT(*)::int AS payment_count
       FROM payment_events
       WHERE order_id = $1`,
      [orderId]
    );
    const paymentCount = paymentResult.rows[0] ? Number(paymentResult.rows[0].payment_count) : 0;

    return classifyDelay({
      order: row,
      offerStats,
      paymentCount,
    });
  }

  return {
    get_order_details,
    get_rider_location,
    get_order_timeline,
    get_delay_reason,
  };
}

module.exports = {
  DELAY_CATEGORIES,
  THRESHOLDS,
  classifyDelay,
  createSupportTools,
};
