'use strict';

const { DISPATCH_RULES } = require('../../config/constants');

function getRetryDelaySeconds(attempt) {
  if (attempt <= 3) return 5;
  if (attempt <= 6) return 10;
  if (attempt <= 10) return 20;
  return 30;
}

function getNextRetryPlan({ attempt = 1, excludedRiderIds = [] }) {
  if (attempt >= DISPATCH_RULES.MAX_RETRY_ATTEMPTS) {
    return {
      shouldRetry: false,
      nextAttempt: null,
      delaySeconds: null,
      nextExcludedRiderIds: [],
    };
  }

  const nextAttempt = attempt + 1;
  // On a fresh cycle after attempt 10, clear excluded riders so newly freed riders can be tried.
  const nextExcludedRiderIds = nextAttempt === 11 ? [] : Array.from(new Set(excludedRiderIds));

  return {
    shouldRetry: true,
    nextAttempt,
    delaySeconds: getRetryDelaySeconds(attempt),
    nextExcludedRiderIds,
  };
}

module.exports = {
  getRetryDelaySeconds,
  getNextRetryPlan,
};
