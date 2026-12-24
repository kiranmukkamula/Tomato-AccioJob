'use strict';

const express = require('express');
const { validateBody } = require('../../middleware/validate');
const { authenticate } = require('../../middleware/auth');
const { registerSchema, loginSchema } = require('./auth.schema');
const { createAuthService } = require('./auth.service');

function createAuthRouter({ pool, jwtSecret }) {
  const router = express.Router();
  const authService = createAuthService({ pool, jwtSecret });

  router.post('/register', validateBody(registerSchema), async (req, res, next) => {
    try {
      const result = await authService.registerUser(req.body);
      return res.status(201).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post('/login', validateBody(loginSchema), async (req, res, next) => {
    try {
      const result = await authService.loginUser(req.body);
      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/me', authenticate(jwtSecret), (req, res) => {
    res.status(200).json({ user: req.user });
  });

  return router;
}

module.exports = { createAuthRouter };
