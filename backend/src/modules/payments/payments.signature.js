'use strict';

const crypto = require('node:crypto');
const { unauthorized } = require('../../utils/errors');

const MAX_WEBHOOK_AGE_SECONDS = 300;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

function parseSignatureHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') {
    return null;
  }

  let timestamp = null;
  let signature = null;

  const parts = headerValue.split(',').map((part) => part.trim());
  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();

    if (key === 't') {
      timestamp = value;
    } else if (key === 'v1') {
      signature = value;
    }
  }

  if (!timestamp || !signature) {
    return null;
  }

  if (!/^\d+$/.test(timestamp)) {
    return null;
  }

  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return null;
  }

  if (!SHA256_HEX_REGEX.test(signature)) {
    return null;
  }

  return { timestamp, timestampSeconds, signature: signature.toLowerCase() };
}

function computeWebhookSignature(secret, timestamp, rawBodyBuffer) {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${timestamp}.`);
  hmac.update(rawBodyBuffer);
  return hmac.digest('hex');
}

function verifyWebhookSignature({
  headerValue,
  rawBody,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxAgeSeconds = MAX_WEBHOOK_AGE_SECONDS,
}) {
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) {
    throw unauthorized('Missing or malformed X-Signature header', 'INVALID_SIGNATURE_HEADER');
  }

  const age = Math.abs(nowSeconds - parsed.timestampSeconds);
  if (age > maxAgeSeconds) {
    throw unauthorized('Webhook timestamp is outside the allowed replay window', 'STALE_WEBHOOK_TIMESTAMP');
  }

  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '', 'utf8');
  const expectedHex = computeWebhookSignature(secret, parsed.timestamp, bodyBuffer);

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signature, 'hex');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw unauthorized('Webhook signature verification failed', 'INVALID_WEBHOOK_SIGNATURE');
  }

  return true;
}

module.exports = {
  MAX_WEBHOOK_AGE_SECONDS,
  parseSignatureHeader,
  computeWebhookSignature,
  verifyWebhookSignature,
};
