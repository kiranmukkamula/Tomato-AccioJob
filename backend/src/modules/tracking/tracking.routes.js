'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { authenticate } = require('../../middleware/auth');
const { validateParams } = require('../../middleware/validate');
const { orderIdParamSchema } = require('../orders/orders.schema');

const DEFAULT_HEARTBEAT_INTERVAL_MS = 20000;

function formatSseFrame({ id, event, data }) {
  const lines = [];
  if (id) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

function createTrackingRouter({
  jwtSecret,
  trackingService,
  pubsub,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
}) {
  const router = express.Router();
  const auth = authenticate(jwtSecret);
  const activeResponses = new Set();

  function closeAllConnections() {
    for (const res of activeResponses) {
      try {
        res.end();
      } catch (_err) {
        // Ignore already-closed sockets during shutdown.
      }
    }
    activeResponses.clear();
  }

  router.get(
    '/:id/track',
    auth,
    validateParams(orderIdParamSchema),
    async (req, res, next) => {
      const orderId = req.params.id;
      const lastEventId = req.headers['last-event-id'] || null;

      let snapshot;
      try {
        // Always fetch a fresh authoritative snapshot from PostgreSQL (handles initial connect & reconnect).
        snapshot = await trackingService.getOrderSnapshot({
          orderId,
          actor: req.user,
        });
      } catch (error) {
        return next(error);
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      activeResponses.add(res);

      let closed = false;
      const safeWrite = (chunk) => {
        if (closed || res.writableEnded || res.destroyed) return;
        try {
          res.write(chunk);
        } catch (_err) {
          cleanup();
        }
      };

      const onEvent = (event) => {
        safeWrite(
          formatSseFrame({
            id: event.id,
            event: event.type,
            data: {
              id: event.id,
              timestamp: event.timestamp,
              order_id: event.order_id,
              ...event.data,
            },
          })
        );
      };

      const heartbeatTimer = setInterval(() => {
        safeWrite(`: heartbeat ${new Date().toISOString()}\n\n`);
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === 'function') {
        heartbeatTimer.unref();
      }

      let cleanedUp = false;
      function cleanup() {
        if (cleanedUp) return;
        cleanedUp = true;
        closed = true;
        clearInterval(heartbeatTimer);
        activeResponses.delete(res);
        if (pubsub) {
          pubsub.unsubscribe(orderId, onEvent);
        }
      }

      req.on('close', cleanup);
      res.on('close', cleanup);

      // Emit initial snapshot immediately.
      const snapshotEventId = crypto.randomUUID();
      safeWrite(
        formatSseFrame({
          id: snapshotEventId,
          event: 'order_snapshot',
          data: {
            id: snapshotEventId,
            timestamp: new Date().toISOString(),
            reconnected: Boolean(lastEventId),
            ...snapshot,
          },
        })
      );

      if (pubsub) {
        await pubsub.subscribe(orderId, onEvent);
      }

      return undefined;
    }
  );

  router.closeAllConnections = closeAllConnections;
  return router;
}

module.exports = {
  createTrackingRouter,
  formatSseFrame,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
};
