'use strict';

const ORDER_STATUS = Object.freeze({
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
});

const PAYMENT_STATUS = Object.freeze({
  UNPAID: 'UNPAID',
  PAID: 'PAID',
});

const OFFER_STATUS = Object.freeze({
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  EXPIRED: 'EXPIRED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
});

const OUTBOX_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PUBLISHED: 'PUBLISHED',
});

const USER_ROLES = Object.freeze({
  CUSTOMER: 'customer',
  RESTAURANT: 'restaurant',
  RIDER: 'rider',
  ADMIN: 'admin',
});

const REDIS_KEYS = Object.freeze({
  RIDERS_GEO: 'riders:geo',
  RIDERS_LAST_SEEN: 'riders:last_seen',
  WORKER_HEARTBEAT: 'worker:heartbeat',
  riderOnlineKey: (riderId) => `rider:online:${riderId}`,
  orderEventsChannel: (orderId) => `order:${orderId}:events`,
});

const QUEUE_NAMES = Object.freeze({
  DISPATCH: 'dispatch',
  MAINTENANCE: 'maintenance',
});

const DISPATCH_RULES = Object.freeze({
  SEARCH_TIERS: [
    { radiusKm: 5, count: 25 },
    { radiusKm: 10, count: 25 },
    { radiusKm: 15, count: 50 },
  ],
  MAX_CANDIDATE_ATTEMPTS: 10,
  MAX_RETRY_ATTEMPTS: 20,
});

// Fixed 64-bit integer key for pg_advisory_lock during schema migrations
const MIGRATION_ADVISORY_LOCK_KEY = '748291046283910';

module.exports = {
  ORDER_STATUS,
  PAYMENT_STATUS,
  OFFER_STATUS,
  OUTBOX_STATUS,
  USER_ROLES,
  REDIS_KEYS,
  QUEUE_NAMES,
  DISPATCH_RULES,
  MIGRATION_ADVISORY_LOCK_KEY,
};
