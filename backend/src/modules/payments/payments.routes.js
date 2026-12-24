'use strict';

const express = require('express');
const { badRequest, validationError } = require('../../utils/errors');
const { paymentWebhookSchema } = require('./payments.schema');
const { verifyWebhookSignature } = require('./payments.signature');
const { createPaymentsService } = require('./payments.service');

/**
 * Mounts POST /api/payments/webhook with express.raw() BEFORE express.json().
 */
function createPaymentsWebhookRouter({ pool, webhookSecret, onPaymentSucceeded }) {
  const router = express.Router();
  const paymentsService = createPaymentsService({ pool });

  router.post(
    '/webhook',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req, res, next) => {
      try {
        const rawBody = req.body;
        if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
          return next(badRequest('Raw JSON request body is required', 'INVALID_BODY'));
        }

        verifyWebhookSignature({
          headerValue: req.headers['x-signature'],
          rawBody,
          secret: webhookSecret,
        });

        let parsedBody;
        try {
          parsedBody = JSON.parse(rawBody.toString('utf8'));
        } catch (_err) {
          return next(badRequest('Webhook body contains invalid JSON', 'INVALID_JSON'));
        }

        const validated = paymentWebhookSchema.safeParse(parsedBody);
        if (!validated.success) {
          const details = validated.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          }));
          return next(validationError('Invalid payment webhook payload', details));
        }

        const result = await paymentsService.processPaymentWebhook(validated.data);
        if (!result.duplicate && !result.ignored && typeof onPaymentSucceeded === 'function') {
          await onPaymentSucceeded({ orderId: result.order_id, status: result.status });
        }
        return res.status(200).json(result);
      } catch (error) {
        return next(error);
      }
    }
  );

  return router;
}

module.exports = { createPaymentsWebhookRouter };
