'use strict';

const { ORDER_STATUS } = require('../../config/constants');

const EARTH_RADIUS_KM = 6371;
const ROAD_DETOUR_FACTOR = 1.3;
const DEFAULT_SPEED_KMH = 25;
const MIN_ETA_SECONDS = 60;
const PREP_BUFFER_SECONDS = 180;

function isValidCoord(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  if (
    !isValidCoord(lat1) ||
    !isValidCoord(lng1) ||
    !isValidCoord(lat2) ||
    !isValidCoord(lng2)
  ) {
    return null;
  }

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((EARTH_RADIUS_KM * c).toFixed(3));
}

function travelSecondsFromKm(distanceKm, speedKmh) {
  if (distanceKm === null || speedKmh <= 0) return null;
  const adjustedKm = distanceKm * ROAD_DETOUR_FACTOR;
  return Math.round((adjustedKm / speedKmh) * 3600);
}

function calculateOrderEta({
  order,
  restaurant,
  rider,
  speedKmh = DEFAULT_SPEED_KMH,
  nowMs = Date.now(),
}) {
  if (!order) {
    return { available: false, is_estimate: true, reason: 'ORDER_MISSING' };
  }

  if (order.status === ORDER_STATUS.DELIVERED || order.status === ORDER_STATUS.CANCELLED) {
    return {
      available: false,
      is_estimate: true,
      reason: 'ORDER_TERMINAL',
      status: order.status,
    };
  }

  const hasRestaurant =
    restaurant && isValidCoord(restaurant.lat) && isValidCoord(restaurant.lng);
  const hasCustomer =
    isValidCoord(order.delivery_lat) && isValidCoord(order.delivery_lng);
  const hasRider =
    rider && isValidCoord(rider.lat) && isValidCoord(rider.lng);

  if (!hasRestaurant && !hasRider) {
    return { available: false, is_estimate: true, reason: 'MISSING_COORDINATES' };
  }

  let totalDistanceKm = 0;
  let totalSeconds = 0;
  let phase = 'TO_CUSTOMER';

  const riderToRestaurantKm =
    hasRider && hasRestaurant
      ? haversineDistanceKm(rider.lat, rider.lng, restaurant.lat, restaurant.lng)
      : null;

  const restaurantToCustomerKm =
    hasRestaurant && hasCustomer
      ? haversineDistanceKm(restaurant.lat, restaurant.lng, order.delivery_lat, order.delivery_lng)
      : null;

  const riderToCustomerKm =
    hasRider && hasCustomer
      ? haversineDistanceKm(rider.lat, rider.lng, order.delivery_lat, order.delivery_lng)
      : null;

  if (order.status === ORDER_STATUS.PICKED_UP) {
    if (riderToCustomerKm !== null) {
      totalDistanceKm = riderToCustomerKm;
    } else if (restaurantToCustomerKm !== null) {
      totalDistanceKm = restaurantToCustomerKm;
    } else {
      return { available: false, is_estimate: true, reason: 'MISSING_COORDINATES' };
    }
    totalSeconds = travelSecondsFromKm(totalDistanceKm, speedKmh);
    phase = 'EN_ROUTE_TO_CUSTOMER';
  } else {
    phase = 'PICKUP_AND_DELIVERY';
    if (riderToRestaurantKm !== null) {
      totalDistanceKm += riderToRestaurantKm;
      totalSeconds += travelSecondsFromKm(riderToRestaurantKm, speedKmh);
    }
    if (restaurantToCustomerKm !== null) {
      totalDistanceKm += restaurantToCustomerKm;
      totalSeconds += travelSecondsFromKm(restaurantToCustomerKm, speedKmh);
    }
    if (totalDistanceKm === 0 && !hasCustomer) {
      return { available: false, is_estimate: true, reason: 'MISSING_COORDINATES' };
    }
    if (order.status === ORDER_STATUS.PLACED || order.status === ORDER_STATUS.ACCEPTED) {
      totalSeconds += PREP_BUFFER_SECONDS;
    }
  }

  const etaSeconds = Math.max(MIN_ETA_SECONDS, totalSeconds);
  const etaMinutes = Math.max(1, Math.round(etaSeconds / 60));

  return {
    available: true,
    is_estimate: true,
    phase,
    distance_km: Number(totalDistanceKm.toFixed(2)),
    rider_to_restaurant_km: riderToRestaurantKm,
    eta_seconds: etaSeconds,
    eta_minutes: etaMinutes,
    estimated_arrival_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    speed_kmh_assumed: speedKmh,
    road_detour_factor: ROAD_DETOUR_FACTOR,
  };
}

module.exports = {
  DEFAULT_SPEED_KMH,
  ROAD_DETOUR_FACTOR,
  haversineDistanceKm,
  calculateOrderEta,
};
