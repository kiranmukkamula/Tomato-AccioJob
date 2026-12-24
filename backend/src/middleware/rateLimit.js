'use strict';

const { AppError } = require('../utils/errors');

function createRateLimiter({ windowMs = 60000, maxRequests = 20 } = {}) {
  const buckets = new Map(); // key -> number[] (timestamps)

  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, fresh);
      }
    }
  }, windowMs);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  function middleware(req, res, next) {
    const key = (req.user && req.user.id) || req.ip || 'anonymous';
    const now = Date.now();
    const cutoff = now - windowMs;

    const existing = buckets.get(key) || [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      const oldestMs = recent[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestMs + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return next(
        new AppError({
          statusCode: 429,
          code: 'RATE_LIMITED',
          message: 'Too many requests; please try again shortly',
          details: { retry_after_seconds: retryAfterSeconds },
        })
      );
    }

    recent.push(now);
    buckets.set(key, recent);
    return next();
  }

  middleware.close = () => {
    clearInterval(cleanupTimer);
    buckets.clear();
  };

  return middleware;
}

module.exports = { createRateLimiter };
