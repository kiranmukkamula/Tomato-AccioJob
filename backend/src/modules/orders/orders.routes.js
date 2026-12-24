'use strict';

const express = require('express');
const { USER_ROLES } = require('../../config/constants');
const { authenticate, authorize } = require('../../middleware/auth');
const { validateBody, validateParams } = require('../../middleware/validate');
const { badRequest } = require('../../utils/errors');
const {
  orderIdParamSchema,
  createOrderSchema,
  updateOrderStatusSchema,
} = require('./orders.schema');
const { createOrdersService } = require('./orders.service');

function createOrdersRouter({ pool, jwtSecret, onOrderReady, onStatusChanged }) {
  const router = express.Router();
  const ordersService = createOrdersService({ pool });
  const auth = authenticate(jwtSecret);

  router.post(
    '/',
    auth,
    authorize(USER_ROLES.CUSTOMER),
    validateBody(createOrderSchema),
    async (req, res, next) => {
      try {
        const rawKey = req.headers['idempotency-key'];
        const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!idempotencyKey) {
          return next(
            badRequest('Idempotency-Key header is required', 'MISSING_IDEMPOTENCY_KEY')
          );
        }

        const result = await ordersService.createOrder({
          actor: req.user,
          idempotencyKey,
          payload: req.body,
        });

        return res.status(result.statusCode).json(result.body);
      } catch (error) {
        return next(error);
      }
    }
  );

  router.get(
    '/:id',
    auth,
    validateParams(orderIdParamSchema),
    async (req, res, next) => {
      try {
        const order = await ordersService.getOrderById({
          orderId: req.params.id,
          actor: req.user,
        });
        return res.status(200).json(order);
      } catch (error) {
        return next(error);
      }
    }
  );

  router.post(
    '/:id/status',
    auth,
    validateParams(orderIdParamSchema),
    validateBody(updateOrderStatusSchema),
    async (req, res, next) => {
      try {
        const result = await ordersService.updateOrderStatus({
          orderId: req.params.id,
          toStatus: req.body.status,
          note: req.body.note,
          actor: req.user,
        });

        // Fast-path hook for Step 5 BullMQ dispatch enqueue (never blocks/fails HTTP if Redis is down)
        if (result.outboxEventId && typeof onOrderReady === 'function') {
          await onOrderReady({
            outboxId: result.outboxEventId,
            orderId: result.order.id,
          });
        }

        if (typeof onStatusChanged === 'function') {
          await onStatusChanged({
            orderId: result.order.id,
            order: result.order,
          });
        }

        return res.status(200).json(result.order);
      } catch (error) {
        return next(error);
      }
    }
  );

  return router;
}

module.exports = { createOrdersRouter };
