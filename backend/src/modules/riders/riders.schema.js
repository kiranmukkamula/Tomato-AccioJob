'use strict';

const { z } = require('zod');

const riderIdParamSchema = z.object({
  id: z.string().uuid('Invalid rider ID'),
});

const offerActionParamsSchema = z.object({
  id: z.string().uuid('Invalid rider ID'),
  offerId: z.string().uuid('Invalid offer ID'),
});

const updateLocationSchema = z.object({
  lat: z.number().finite('Latitude must be a finite number').min(-90, 'Latitude must be >= -90').max(90, 'Latitude must be <= 90'),
  lng: z.number().finite('Longitude must be a finite number').min(-180, 'Longitude must be >= -180').max(180, 'Longitude must be <= 180'),
  timestamp: z.union([z.number().finite().positive(), z.string().datetime()]).optional(),
});

module.exports = {
  riderIdParamSchema,
  offerActionParamsSchema,
  updateLocationSchema,
};
