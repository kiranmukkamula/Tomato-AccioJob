'use strict';

const express = require('express');
const { validateBody } = require('../../middleware/validate');
const { evalActorsSchema } = require('./eval.schema');
const { createEvalService } = require('./eval.service');
const { notFound } = require('../../utils/errors');

function createEvalRouter({ pool, redisClient, env }) {
  const router = express.Router();
  const evalService = createEvalService({ pool, redisClient, env });

  router.post(
    '/actors',
    (req, _res, next) => {
      if (!env.ENABLE_EVAL_HOOKS) {
        return next(notFound('Evaluation hooks are disabled', 'EVAL_DISABLED'));
      }
      return next();
    },
    validateBody(evalActorsSchema),
    async (req, res, next) => {
      try {
        const result = await evalService.createActors(req.body);
        return res.status(201).json(result);
      } catch (error) {
        return next(error);
      }
    }
  );

  return router;
}

module.exports = { createEvalRouter };
