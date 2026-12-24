'use strict';

const jwt = require('jsonwebtoken');
const { unauthorized, forbidden } = require('../utils/errors');

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') {
    return null;
  }
  const [scheme, token] = header.split(' ');
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
    return null;
  }
  return token.trim();
}

function authenticate(jwtSecret) {
  return (req, _res, next) => {
    const token = extractBearerToken(req);
    if (!token) {
      return next(unauthorized('Missing or malformed Authorization header', 'MISSING_TOKEN'));
    }

    try {
      const payload = jwt.verify(token, jwtSecret);
      req.user = {
        id: payload.sub,
        role: payload.role,
        email: payload.email,
        riderId: payload.riderId || null,
        restaurantId: payload.restaurantId || null,
      };
      return next();
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        return next(unauthorized('Authentication token has expired', 'TOKEN_EXPIRED'));
      }
      return next(unauthorized('Invalid authentication token', 'INVALID_TOKEN'));
    }
  };
}

function authorize(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(unauthorized('Authentication required', 'UNAUTHORIZED'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        forbidden(`Role '${req.user.role}' is not allowed to access this resource`, 'FORBIDDEN')
      );
    }
    return next();
  };
}

module.exports = { authenticate, authorize, extractBearerToken };
