'use strict';

const express = require('express');
const { USER_ROLES } = require('../../config/constants');
const { authenticate, authorize } = require('../../middleware/auth');
const { validateBody, validateParams } = require('../../middleware/validate');
const { riderIdParamSchema, offerActionParamsSchema, updateLocationSchema } = require('./riders.schema');
const { createRidersService } = require('./riders.service');

function createRidersRouter({ pool, redisClient, env, dispatchService, onLocationUpdated }) {
  const router = express.Router();
  const ridersService = createRidersService({ pool, redisClient, env, onLocationUpdated });
  const auth = authenticate(env.JWT_SECRET);

  router.post(
    '/:id/location',
    auth,
    authorize(USER_ROLES.RIDER, USER_ROLES.ADMIN),
    validateParams(riderIdParamSchema),
    validateBody(updateLocationSchema),
    async (req, res, next) => {
      try {
        const result = await ridersService.updateRiderLocation({
          riderId: req.params.id,
          lat: req.body.lat,
          lng: req.body.lng,
          timestamp: req.body.timestamp,
          actor: req.user,
        });
        return res.status(200).json(result);
      } catch (error) {
        return next(error);
      }
    }
  );

  if (dispatchService) {
    router.get(
      '/:id/offers',
      auth,
      authorize(USER_ROLES.RIDER, USER_ROLES.ADMIN),
      validateParams(riderIdParamSchema),
      async (req, res, next) => {
        try {
          const result = await dispatchService.getRiderPendingOffers({
            riderId: req.params.id,
            actor: req.user,
          });
          return res.status(200).json(result);
        } catch (error) {
          return next(error);
        }
      }
    );

    router.post(
      '/:id/offers/:offerId/accept',
      auth,
      authorize(USER_ROLES.RIDER, USER_ROLES.ADMIN),
      validateParams(offerActionParamsSchema),
      async (req, res, next) => {
        try {
          const result = await dispatchService.acceptOffer({
            riderId: req.params.id,
            offerId: req.params.offerId,
            actor: req.user,
          });
          return res.status(200).json(result);
        } catch (error) {
          return next(error);
        }
      }
    );
  }

  return router;
}

module.exports = { createRidersRouter };
