'use strict';

const crypto = require('node:crypto');
const { REDIS_KEYS } = require('../../config/constants');
const logger = require('../../utils/logger');

/**
 * Shared Redis Pub/Sub multiplexer for SSE clients.
 * Maintains ONE Redis subscriber connection regardless of how many clients are connected.
 */
function createTrackingPubSub({ subscriberClient, publisherClient }) {
  const listenersByOrder = new Map(); // orderId -> Set<fn(event)>
  let hasConnectedOnce = false;

  if (subscriberClient && typeof subscriberClient.on === 'function') {
    subscriberClient.on('message', (channel, message) => {
      const match = /^order:(.+):events$/.exec(channel);
      if (!match) return;
      const orderId = match[1];
      const listeners = listenersByOrder.get(orderId);
      if (!listeners || listeners.size === 0) return;

      let event;
      try {
        event = JSON.parse(message);
      } catch (error) {
        logger.warn('Failed to parse tracking Pub/Sub message', { channel, error: error.message });
        return;
      }

      for (const listener of listeners) {
        try {
          listener(event);
        } catch (listenerError) {
          logger.warn('Tracking SSE listener threw an error', {
            orderId,
            error: listenerError.message,
          });
        }
      }
    });

    subscriberClient.on('ready', () => {
      if (!hasConnectedOnce) {
        hasConnectedOnce = true;
        return;
      }
      // Re-subscribe active channels automatically after a Redis reconnection.
      const activeChannels = Array.from(listenersByOrder.keys()).map((orderId) =>
        REDIS_KEYS.orderEventsChannel(orderId)
      );
      if (activeChannels.length > 0) {
        logger.info('Redis Pub/Sub reconnected; resubscribing tracking channels', {
          count: activeChannels.length,
        });
        Promise.resolve(subscriberClient.subscribe(...activeChannels)).catch((error) => {
          logger.warn('Failed to resubscribe tracking channels', { error: error.message });
        });
      }
    });
  }

  async function subscribe(orderId, listener) {
    let listeners = listenersByOrder.get(orderId);
    const isFirstListener = !listeners || listeners.size === 0;
    if (!listeners) {
      listeners = new Set();
      listenersByOrder.set(orderId, listeners);
    }
    listeners.add(listener);

    if (isFirstListener && subscriberClient) {
      try {
        await subscriberClient.subscribe(REDIS_KEYS.orderEventsChannel(orderId));
      } catch (error) {
        logger.warn('Failed to subscribe to Redis tracking channel', {
          orderId,
          error: error.message,
        });
      }
    }
  }

  async function unsubscribe(orderId, listener) {
    const listeners = listenersByOrder.get(orderId);
    if (!listeners) return;
    listeners.delete(listener);

    if (listeners.size === 0) {
      listenersByOrder.delete(orderId);
      if (subscriberClient) {
        try {
          await subscriberClient.unsubscribe(REDIS_KEYS.orderEventsChannel(orderId));
        } catch (error) {
          logger.warn('Failed to unsubscribe from Redis tracking channel', {
            orderId,
            error: error.message,
          });
        }
      }
    }
  }

  async function publish(orderId, type, data) {
    if (!publisherClient) return null;
    const event = {
      id: crypto.randomUUID(),
      type,
      timestamp: new Date().toISOString(),
      order_id: orderId,
      data,
    };

    try {
      await publisherClient.publish(
        REDIS_KEYS.orderEventsChannel(orderId),
        JSON.stringify(event)
      );
      return event;
    } catch (error) {
      logger.warn('Failed to publish tracking event to Redis', {
        orderId,
        type,
        error: error.message,
      });
      return null;
    }
  }

  function getActiveChannelCount() {
    return listenersByOrder.size;
  }

  function getActiveListenerCount(orderId) {
    const listeners = listenersByOrder.get(orderId);
    return listeners ? listeners.size : 0;
  }

  async function close() {
    const activeChannels = Array.from(listenersByOrder.keys()).map((orderId) =>
      REDIS_KEYS.orderEventsChannel(orderId)
    );
    listenersByOrder.clear();
    if (subscriberClient && activeChannels.length > 0) {
      try {
        await subscriberClient.unsubscribe(...activeChannels);
      } catch (_err) {
        // Ignore errors during shutdown.
      }
    }
  }

  return {
    subscribe,
    unsubscribe,
    publish,
    getActiveChannelCount,
    getActiveListenerCount,
    close,
  };
}

module.exports = { createTrackingPubSub };
