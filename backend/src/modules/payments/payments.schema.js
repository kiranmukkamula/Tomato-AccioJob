'use strict';

const { z } = require('zod');

const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1, 'Payment event id is required').max(200),
  type: z.string().trim().min(1, 'Payment event type is required').max(100),
  data: z.object({
    order_id: z.string().uuid('Valid order_id UUID is required'),
    amount: z.number().finite('Amount must be a finite number').gt(0, 'Amount must be greater than 0'),
  }),
});

module.exports = { paymentWebhookSchema };
