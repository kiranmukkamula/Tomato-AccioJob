'use strict';

const { ORDER_STATUS, PAYMENT_STATUS, USER_ROLES } = require('../../config/constants');
const { conflict, forbidden } = require('../../utils/errors');

const ALLOWED_TRANSITIONS = Object.freeze({
  [ORDER_STATUS.PLACED]: new Set([ORDER_STATUS.ACCEPTED, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.ACCEPTED]: new Set([ORDER_STATUS.READY, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.READY]: new Set([ORDER_STATUS.PICKED_UP, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.PICKED_UP]: new Set([ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.DELIVERED]: new Set(),
  [ORDER_STATUS.CANCELLED]: new Set(),
});

const TRANSITION_ROLES = Object.freeze({
  [`${ORDER_STATUS.PLACED}->${ORDER_STATUS.ACCEPTED}`]: new Set([USER_ROLES.RESTAURANT, USER_ROLES.ADMIN]),
  [`${ORDER_STATUS.PLACED}->${ORDER_STATUS.CANCELLED}`]: new Set([USER_ROLES.CUSTOMER, USER_ROLES.RESTAURANT, USER_ROLES.ADMIN]),
  [`${ORDER_STATUS.ACCEPTED}->${ORDER_STATUS.READY}`]: new Set([USER_ROLES.RESTAURANT, USER_ROLES.ADMIN]),
  [`${ORDER_STATUS.ACCEPTED}->${ORDER_STATUS.CANCELLED}`]: new Set([USER_ROLES.CUSTOMER, USER_ROLES.RESTAURANT, USER_ROLES.ADMIN]),
  [`${ORDER_STATUS.READY}->${ORDER_STATUS.PICKED_UP}`]: new Set([USER_ROLES.RIDER, USER_ROLES.ADMIN]),
  [`${ORDER_STATUS.READY}->${ORDER_STATUS.CANCELLED}`]: new Set([USER_ROLES.CUSTOMER, USER_ROLES.RESTAURANT, USER_ROLES.ADMIN]),
  [`${ORDER_STATUS.PICKED_UP}->${ORDER_STATUS.DELIVERED}`]: new Set([USER_ROLES.RIDER, USER_ROLES.ADMIN]),
  // Emergency cancellation after pickup is restricted strictly to admins
  [`${ORDER_STATUS.PICKED_UP}->${ORDER_STATUS.CANCELLED}`]: new Set([USER_ROLES.ADMIN]),
});

function assertTransitionAllowed({ order, toStatus, actor }) {
  const fromStatus = order.status;
  const allowedNext = ALLOWED_TRANSITIONS[fromStatus];

  if (!allowedNext || !allowedNext.has(toStatus)) {
    throw conflict(
      `Cannot transition order from ${fromStatus} to ${toStatus}`,
      'INVALID_TRANSITION',
      { from: fromStatus, to: toStatus }
    );
  }

  const transitionKey = `${fromStatus}->${toStatus}`;
  const allowedRoles = TRANSITION_ROLES[transitionKey];
  if (!allowedRoles || !allowedRoles.has(actor.role)) {
    throw forbidden(
      `Role '${actor.role}' cannot transition order from ${fromStatus} to ${toStatus}`,
      'FORBIDDEN_TRANSITION'
    );
  }

  // Ownership checks for non-admin actors
  if (actor.role === USER_ROLES.CUSTOMER && order.customer_id !== actor.id) {
    throw forbidden('You can only update your own orders', 'FORBIDDEN');
  }
  if (actor.role === USER_ROLES.RESTAURANT && order.restaurant_id !== actor.restaurantId) {
    throw forbidden('You can only update orders for your restaurant', 'FORBIDDEN');
  }
  if (actor.role === USER_ROLES.RIDER && order.rider_id !== actor.riderId) {
    throw forbidden('You can only update orders assigned to you', 'FORBIDDEN');
  }

  // Payment must succeed before an order can move from PLACED -> ACCEPTED
  if (
    fromStatus === ORDER_STATUS.PLACED &&
    toStatus === ORDER_STATUS.ACCEPTED &&
    order.payment_status !== PAYMENT_STATUS.PAID
  ) {
    throw conflict(
      'Order cannot be accepted until payment succeeds',
      'PAYMENT_REQUIRED'
    );
  }
}

module.exports = {
  ALLOWED_TRANSITIONS,
  TRANSITION_ROLES,
  assertTransitionAllowed,
};
