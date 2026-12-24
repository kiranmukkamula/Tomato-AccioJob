'use strict';

const crypto = require('node:crypto');
const { ORDER_STATUS, PAYMENT_STATUS, OFFER_STATUS, OUTBOX_STATUS, USER_ROLES } = require('../../config/constants');
const { withTransaction } = require('../../config/postgres');
const { conflict, forbidden, notFound } = require('../../utils/errors');
const { assertTransitionAllowed } = require('./orders.stateMachine');

function toCents(amount) {
  return Math.round(Number(amount) * 100);
}

function calculateOrderTotal(items) {
  const totalCents = items.reduce((sum, item) => sum + toCents(item.price) * item.quantity, 0);
  return Number((totalCents / 100).toFixed(2));
}

function formatOrderResponse(row) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    items: row.items,
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    delay_reason: row.delay_reason,
    version: row.version,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function createOrdersService({ pool }) {
  async function createOrder({ actor, idempotencyKey, payload }) {
    const endpoint = 'POST /api/orders';
    const requestHash = hashPayload({
      restaurant_id: payload.restaurant_id,
      items: payload.items,
      delivery_lat: payload.delivery_lat,
      delivery_lng: payload.delivery_lng,
    });

    return withTransaction(pool, async (client) => {
      // Serialize concurrent requests using the same (actor, endpoint, Idempotency-Key)
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `${actor.id}:${endpoint}:${idempotencyKey}`,
      ]);

      const existingKey = await client.query(
        `SELECT request_hash, status_code, response_body
         FROM idempotency_keys
         WHERE actor_id = $1 AND endpoint = $2 AND key = $3`,
        [actor.id, endpoint, idempotencyKey]
      );

      if (existingKey.rowCount > 0) {
        const saved = existingKey.rows[0];
        if (saved.request_hash !== requestHash) {
          throw conflict(
            'Idempotency-Key was already used with a different request payload',
            'IDEMPOTENCY_KEY_REUSED'
          );
        }
        return {
          statusCode: saved.status_code,
          body: saved.response_body,
          replayed: true,
        };
      }

      const restaurantCheck = await client.query('SELECT id FROM restaurants WHERE id = $1', [
        payload.restaurant_id,
      ]);
      if (restaurantCheck.rowCount === 0) {
        throw notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
      }

      // Compute total exclusively on the server
      const serverTotal = calculateOrderTotal(payload.items);

      const orderResult = await client.query(
        `INSERT INTO orders (
           customer_id, restaurant_id, status, payment_status,
           total, items, delivery_lat, delivery_lng
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         RETURNING *`,
        [
          actor.id,
          payload.restaurant_id,
          ORDER_STATUS.PLACED,
          PAYMENT_STATUS.UNPAID,
          serverTotal,
          JSON.stringify(payload.items),
          payload.delivery_lat,
          payload.delivery_lng,
        ]
      );
      const order = orderResult.rows[0];

      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, note)
         VALUES ($1, NULL, $2, $3, $4)`,
        [order.id, ORDER_STATUS.PLACED, actor.id, 'Order created']
      );

      const responseBody = formatOrderResponse(order);

      await client.query(
        `INSERT INTO idempotency_keys (actor_id, endpoint, key, request_hash, status_code, response_body)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [actor.id, endpoint, idempotencyKey, requestHash, 201, JSON.stringify(responseBody)]
      );

      return {
        statusCode: 201,
        body: responseBody,
        replayed: false,
      };
    });
  }

  async function getOrderById({ orderId, actor }) {
    const result = await pool.query('SELECT * FROM orders WHERE id = $1', [orderId]);
    if (result.rowCount === 0) {
      throw notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const order = result.rows[0];

    const isAllowed =
      actor.role === USER_ROLES.ADMIN ||
      (actor.role === USER_ROLES.CUSTOMER && order.customer_id === actor.id) ||
      (actor.role === USER_ROLES.RESTAURANT && order.restaurant_id === actor.restaurantId) ||
      (actor.role === USER_ROLES.RIDER && order.rider_id === actor.riderId);

    if (!isAllowed) {
      throw forbidden('You do not have permission to view this order', 'FORBIDDEN');
    }

    return formatOrderResponse(order);
  }

  async function updateOrderStatus({ orderId, toStatus, note, actor }) {
    return withTransaction(pool, async (client) => {
      // Canonical lock order: orders -> riders -> dispatch_offers
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderResult.rowCount === 0) {
        throw notFound('Order not found', 'ORDER_NOT_FOUND');
      }
      const order = orderResult.rows[0];

      assertTransitionAllowed({ order, toStatus, actor });

      let updatedOrder;
      let outboxEventId = null;

      if (toStatus === ORDER_STATUS.CANCELLED) {
        // Lock associated rider(s) in deterministic order before dispatch_offers
        const pendingOfferLookup = await client.query(
          `SELECT id, rider_id FROM dispatch_offers
           WHERE order_id = $1 AND status = $2`,
          [order.id, OFFER_STATUS.PENDING]
        );
        const riderIdsToLock = Array.from(
          new Set(
            [order.rider_id, ...pendingOfferLookup.rows.map((r) => r.rider_id)].filter(Boolean)
          )
        ).sort();

        if (riderIdsToLock.length > 0) {
          await client.query(
            `SELECT id FROM riders WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
            [riderIdsToLock]
          );
        }

        // Guarded transition guarantees exact-once capacity release
        const cancelResult = await client.query(
          `UPDATE orders
           SET status = $1,
               cancelled_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $2 AND status = $3
           RETURNING *`,
          [ORDER_STATUS.CANCELLED, order.id, order.status]
        );
        if (cancelResult.rowCount !== 1) {
          throw conflict('Order status changed concurrently; please retry', 'CONCURRENT_UPDATE');
        }
        updatedOrder = cancelResult.rows[0];

        // Cancel any PENDING offers and release reserved capacity exactly once
        const cancelledOffers = await client.query(
          `UPDATE dispatch_offers
           SET status = $1, resolved_at = NOW()
           WHERE order_id = $2 AND status = $3
           RETURNING rider_id`,
          [OFFER_STATUS.CANCELLED, order.id, OFFER_STATUS.PENDING]
        );
        for (const offerRow of cancelledOffers.rows) {
          await client.query(
            `UPDATE riders
             SET pending_offers_count = pending_offers_count - 1,
                 updated_at = NOW()
             WHERE id = $1 AND pending_offers_count > 0`,
            [offerRow.rider_id]
          );
        }

        // Release active_load if a rider had already accepted this order
        if (order.rider_id) {
          await client.query(
            `UPDATE riders
             SET active_load = active_load - 1,
                 updated_at = NOW()
             WHERE id = $1 AND active_load > 0`,
            [order.rider_id]
          );
        }
      } else if (toStatus === ORDER_STATUS.DELIVERED) {
        if (order.rider_id) {
          await client.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [order.rider_id]);
        }

        const deliverResult = await client.query(
          `UPDATE orders
           SET status = $1,
               delivered_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $2 AND status = $3
           RETURNING *`,
          [ORDER_STATUS.DELIVERED, order.id, ORDER_STATUS.PICKED_UP]
        );
        if (deliverResult.rowCount !== 1) {
          throw conflict('Order status changed concurrently; please retry', 'CONCURRENT_UPDATE');
        }
        updatedOrder = deliverResult.rows[0];

        if (order.rider_id) {
          await client.query(
            `UPDATE riders
             SET active_load = active_load - 1,
                 updated_at = NOW()
             WHERE id = $1 AND active_load > 0`,
            [order.rider_id]
          );
        }
      } else if (toStatus === ORDER_STATUS.READY) {
        const readyResult = await client.query(
          `UPDATE orders
           SET status = $1,
               ready_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $2 AND status = $3
           RETURNING *`,
          [ORDER_STATUS.READY, order.id, order.status]
        );
        if (readyResult.rowCount !== 1) {
          throw conflict('Order status changed concurrently; please retry', 'CONCURRENT_UPDATE');
        }
        updatedOrder = readyResult.rows[0];

        // Transactional outbox guarantees dispatch event is never lost
        const outboxResult = await client.query(
          `INSERT INTO dispatch_outbox (event_type, order_id, payload, status, next_attempt_at)
           VALUES ($1, $2, $3::jsonb, $4, NOW())
           RETURNING id`,
          [
            'ORDER_READY',
            order.id,
            JSON.stringify({ attempt: 1, excludedRiderIds: [] }),
            OUTBOX_STATUS.PENDING,
          ]
        );
        outboxEventId = outboxResult.rows[0].id;
      } else {
        const timestampColumn =
          toStatus === ORDER_STATUS.ACCEPTED
            ? 'accepted_at'
            : toStatus === ORDER_STATUS.PICKED_UP
              ? 'picked_up_at'
              : null;

        const updateSql = timestampColumn
          ? `UPDATE orders
             SET status = $1, ${timestampColumn} = NOW(), version = version + 1, updated_at = NOW()
             WHERE id = $2 AND status = $3
             RETURNING *`
          : `UPDATE orders
             SET status = $1, version = version + 1, updated_at = NOW()
             WHERE id = $2 AND status = $3
             RETURNING *`;

        const updateResult = await client.query(updateSql, [toStatus, order.id, order.status]);
        if (updateResult.rowCount !== 1) {
          throw conflict('Order status changed concurrently; please retry', 'CONCURRENT_UPDATE');
        }
        updatedOrder = updateResult.rows[0];
      }

      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, note)
         VALUES ($1, $2, $3, $4, $5)`,
        [order.id, order.status, toStatus, actor.id, note || null]
      );

      return {
        order: formatOrderResponse(updatedOrder),
        outboxEventId,
      };
    });
  }

  return {
    createOrder,
    getOrderById,
    updateOrderStatus,
  };
}

module.exports = {
  createOrdersService,
  calculateOrderTotal,
  formatOrderResponse,
};
