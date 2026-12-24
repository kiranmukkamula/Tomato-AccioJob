'use strict';

const { z } = require('zod');
const { USER_ROLES } = require('../../config/constants');

const roleValues = Object.values(USER_ROLES);

const registerSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  role: z.enum(roleValues).default(USER_ROLES.CUSTOMER),
  // Optional profile fields for restaurant/rider registration
  restaurantName: z.string().trim().min(1).max(120).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
});

module.exports = { registerSchema, loginSchema };
