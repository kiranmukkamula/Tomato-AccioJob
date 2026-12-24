'use strict';

const express = require('express');
const { USER_ROLES } = require('../../config/constants');
const { authenticate, authorize } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { createRateLimiter } = require('../../middleware/rateLimit');
const { supportAskSchema } = require('./support.schema');
const { createSupportService } = require('./support.service');

function createSupportRouter({ pool, env, llmGenerator, rateLimitMax = 20, rateLimitWindowMs = 60000 }) {
  const router = express.Router();
  const supportService = createSupportService({ pool, env, llmGenerator });
  const auth = authenticate(env.JWT_SECRET);
  const limiter = createRateLimiter({ windowMs: rateLimitWindowMs, maxRequests: rateLimitMax });

  router.post(
    '/ask',
    auth,
    authorize(USER_ROLES.CUSTOMER, USER_ROLES.ADMIN),
    limiter,
    validateBody(supportAskSchema),
    async (req, res, next) => {
      try {
        const result = await supportService.askSupport({
          orderId: req.body.order_id,
          question: req.body.question,
          actor: req.user,
        });
        return res.status(200).json(result);
      } catch (error) {
        return next(error);
      }
    }
  );

  router.closeRateLimiter = limiter.close;
  return router;
}

module.exports = { createSupportRouter };
