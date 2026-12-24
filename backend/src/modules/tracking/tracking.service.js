'use strict';

const { ORDER_STATUS, USER_ROLES } = require('../../config/constants');
const { forbidden, notFound } = require('../../utils/errors');
const logger = require('../../utils/logger');
const { calculateOrderEta, DEFAULT_SPEED_KMH } = require('./eta');

function assertCanTrackOrder(order, actor) {
  const allowed =
    actor.role === USER_ROLES.ADMIN ||
    (actor.role === USER_ROLES.CUSTOMER && order.customer_id === actor.id) ||
    (actor.role === USER_ROLES.RESTAURANT && order.restaurant_id === actor.restaurantId) ||
    (actor.role === USER_ROLES.RIDER && order.rider_id === actor.riderId);

  if (!allowed) {
    throw forbidden('You do not have permission to track this order', 'FORBIDDEN');
  }
}

function buildSnapshotPayload(row, speedKmh = DEFAULT_SPEED_KMH) {
  const restaurant = {
    lat: row.restaurant_lat,
    lng: row.restaurant_lng,
  };
  const rider =
    row.rider_id && row.rider_lat !== null && row.rider_lng !== null
      ? {
          id: row.rider_id,
          lat: row.rider_lat,
          lng: row.rider_lng,
          is_online: row.rider_is_online,
          last_seen_at: row.rider_last_seen_at,
        }
      : row.rider_id
        ? {
            id: row.rider_id,
            lat: null,
            lng: null,
            is_online: row.rider_is_online,
            last_seen_at: row.rider_last_seen_at,
          }
        : null;

  const eta = calculateOrderEta({
    order: row,
    restaurant,
    rider,
    speedKmh,
  });

  return {
    order_id: row.id,
    status: row.status,
    total: Number(row.total),
    rider_id: row.rider_id,
    delay_reason: row.delay_reason,
    rider_location: rider
      ? {
          lat: rider.lat,
          lng: rider.lng,
          is_online: rider.is_online,
          last_seen_at: rider.last_seen_at,
        }
      : null,
    eta,
    updated_at: row.updated_at,
  };
}

function createTrackingService({ pool, pubsub, speedKmh = DEFAULT_SPEED_KMH }) {
  async function loadOrderTrackingRow(orderId) {
    const result = await pool.query(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id,
              o.status, o.total, o.delivery_lat, o.delivery_lng,
              o.delay_reason, o.updated_at,
              r.lat AS restaurant_lat, r.lng AS restaurant_lng,
              rd.lat AS rider_lat, rd.lng AS rider_lng,
              rd.is_online AS rider_is_online, rd.last_seen_at AS rider_last_seen_at
       FROM orders o
       LEFT JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN riders rd ON rd.id = o.rider_id
       WHERE o.id = $1`,
      [orderId]
    );
    return result.rowCount > 0 ? result.rows[0] : null;
  }

  async function getOrderSnapshot({ orderId, actor }) {
    const row = await loadOrderTrackingRow(orderId);
    if (!row) {
      throw notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    assertCanTrackOrder(row, actor);
    return buildSnapshotPayload(row, speedKmh);
  }

  async function publishOrderStatusChange({ orderId }) {
    if (!pubsub) return;
    try {
      const row = await loadOrderTrackingRow(orderId);
      if (!row) return;
      const snapshot = buildSnapshotPayload(row, speedKmh);

      await pubsub.publish(orderId, 'order_status', {
        status: snapshot.status,
        rider_id: snapshot.rider_id,
        delay_reason: snapshot.delay_reason,
        updated_at: snapshot.updated_at,
      });

      await pubsub.publish(orderId, 'eta_update', snapshot.eta);
    } catch (error) {
      logger.warn('Failed to publish order status tracking event', {
        orderId,
        error: error.message,
      });
    }
  }

  async function publishRiderLocationUpdate({ riderId, lat, lng, isOnline, lastSeenAt }) {
    if (!pubsub) return;
    try {
      const activeOrders = await pool.query(
        `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng,
                r.lat AS restaurant_lat, r.lng AS restaurant_lng
         FROM orders o
         LEFT JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.rider_id = $1
           AND o.status IN ($2, $3)`,
        [riderId, ORDER_STATUS.READY, ORDER_STATUS.PICKED_UP]
      );

      for (const order of activeOrders.rows) {
        const eta = calculateOrderEta({
          order,
          restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
          rider: { id: riderId, lat, lng, is_online: isOnline, last_seen_at: lastSeenAt },
          speedKmh,
        });

        await pubsub.publish(order.id, 'rider_location', {
          rider_id: riderId,
          lat,
          lng,
          is_online: isOnline,
          last_seen_at: lastSeenAt,
        });

        await pubsub.publish(order.id, 'eta_update', eta);
      }
    } catch (error) {
      logger.warn('Failed to publish rider location tracking event', {
        riderId,
        error: error.message,
      });
    }
  }

  return {
    getOrderSnapshot,
    publishOrderStatusChange,
    publishRiderLocationUpdate,
  };
}

module.exports = {
  createTrackingService,
  buildSnapshotPayload,
};
