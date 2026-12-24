'use strict';

const { ORDER_STATUS, PAYMENT_STATUS } = require('../../config/constants');
const { withTransaction } = require('../../config/postgres');
const { badRequest, notFound } = require('../../utils/errors');

function toCents(amount) {
  return Math.round(Number(amount) * 100);
}

function createPaymentsService({ pool }) {
  async function processPaymentWebhook(event) {
    const { id: eventId, type: eventType, data } = event;
    const { order_id: orderId, amount } = data;

    return withTransaction(pool, async (client) => {
      // Lock the order first to serialize concurrent webhooks for the same order
      // and avoid FK violations on unknown order IDs.
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderResult.rowCount === 0) {
        throw notFound('Order not found for payment event', 'ORDER_NOT_FOUND');
      }
      const order = orderResult.rows[0];

      // Idempotent event recording
      const eventInsert = await client.query(
        `INSERT INTO payment_events (event_id, order_id, event_type, amount)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [eventId, orderId, eventType, amount]
      );

      if (eventInsert.rowCount === 0) {
        return {
          received: true,
          duplicate: true,
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
        };
      }

      if (eventType !== 'payment.succeeded') {
        return {
          received: true,
          duplicate: false,
          ignored: true,
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
        };
      }

      // Reject mismatched payment amount (rolls back payment_events insert so nothing is recorded as paid)
      if (toCents(amount) !== toCents(order.total)) {
        throw badRequest('Payment amount does not match order total', 'PAYMENT_AMOUNT_MISMATCH', {
          expected: Number(order.total),
          received: Number(amount),
        });
      }

      let updatedOrder = order;

      if (order.status === ORDER_STATUS.PLACED) {
        const updateResult = await client.query(
          `UPDATE orders
           SET payment_status = $1,
               status = $2,
               accepted_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $3 AND status = $4
           RETURNING *`,
          [PAYMENT_STATUS.PAID, ORDER_STATUS.ACCEPTED, order.id, ORDER_STATUS.PLACED]
        );
        updatedOrder = updateResult.rows[0];

        await client.query(
          `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, note)
           VALUES ($1, $2, $3, NULL, $4)`,
          [order.id, ORDER_STATUS.PLACED, ORDER_STATUS.ACCEPTED, `Payment succeeded (${eventId})`]
        );
      } else if (order.payment_status !== PAYMENT_STATUS.PAID) {
        const updateResult = await client.query(
          `UPDATE orders
           SET payment_status = $1,
               updated_at = NOW()
           WHERE id = $2
           RETURNING *`,
          [PAYMENT_STATUS.PAID, order.id]
        );
        updatedOrder = updateResult.rows[0];
      }

      return {
        received: true,
        duplicate: false,
        order_id: updatedOrder.id,
        status: updatedOrder.status,
        payment_status: updatedOrder.payment_status,
        total: Number(updatedOrder.total),
      };
    });
  }

  return { processPaymentWebhook };
}

module.exports = { createPaymentsService };
