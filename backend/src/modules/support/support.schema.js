'use strict';

const { z } = require('zod');

const supportAskSchema = z.object({
  order_id: z.string().uuid('Valid order_id UUID is required'),
  question: z
    .string()
    .trim()
    .min(1, 'Question cannot be empty')
    .max(500, 'Question must be at most 500 characters'),
});

module.exports = { supportAskSchema };
