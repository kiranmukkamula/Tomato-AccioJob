'use strict';

const crypto = require('node:crypto');

function parseArgs(argv) {
  const args = {
    baseUrl: process.env.SIMULATOR_BASE_URL || 'http://localhost:8081',
    webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    orders: Number(process.env.SIMULATOR_ORDERS || 200),
    riders: Number(process.env.SIMULATOR_RIDERS || 100),
    restaurants: Number(process.env.SIMULATOR_RESTAURANTS || 10),
    customers: Number(process.env.SIMULATOR_CUSTOMERS || 50),
    riderCapacity: Number(process.env.SIMULATOR_RIDER_CAPACITY || 2),
    acceptProbability: Number(process.env.SIMULATOR_ACCEPT_RATE || 0.85),
    centerLat: Number(process.env.SIMULATOR_LAT || 12.9716),
    centerLng: Number(process.env.SIMULATOR_LNG || 77.5946),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (!val) continue;
    if (key === '--base-url') args.baseUrl = val;
    if (key === '--orders') args.orders = Number(val);
    if (key === '--riders') args.riders = Number(val);
    if (key === '--restaurants') args.restaurants = Number(val);
    if (key === '--customers') args.customers = Number(val);
    if (key === '--capacity') args.riderCapacity = Number(val);
    if (key === '--accept-rate') args.acceptProbability = Number(val);
    if (key === '--secret') args.webhookSecret = val;
  }

  return args;
}

function signWebhook(rawBody, secret) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

async function httpJson(url, { method = 'GET', body, rawBody, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_err) {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runSimulator() {
  const cfg = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();
  console.log('Starting Tomato dispatch simulator with config:', JSON.stringify(cfg));

  // 1. Seed actors via official evaluator hook
  const actorsRes = await httpJson(`${cfg.baseUrl}/api/eval/actors`, {
    method: 'POST',
    body: {
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: { lat: cfg.centerLat, lng: cfg.centerLng },
      rider_capacity: cfg.riderCapacity,
    },
  });
  if (actorsRes.status !== 201) {
    throw new Error(`POST /api/eval/actors failed (${actorsRes.status}): ${JSON.stringify(actorsRes.body)}`);
  }

  const { riders, restaurants, customers } = actorsRes.body;
  const orderAssignments = new Map(); // orderId -> Set<riderId>
  const ordersOffered = new Set(); // unique orderIds that received at least one offer
  const ordersIgnored = new Set(); // unique orderIds with at least one ignored offer
  const riderLoads = new Map(riders.map((r) => [r.id, 0]));
  const readyAtByOrder = new Map();
  const assignmentLatenciesMs = [];
  const seenOfferActions = new Set();

  let createdCount = 0;
  let paidCount = 0;
  let readyCount = 0;
  let acceptedOffersCount = 0;
  let ignoredOffersCount = 0;
  let duplicateAssignments = 0;
  let capacityViolations = 0;

  // 2. Place, pay, and mark READY orders
  const batchSize = 20;
  for (let i = 0; i < cfg.orders; i += batchSize) {
    const slice = Array.from({ length: Math.min(batchSize, cfg.orders - i) }, (_, k) => i + k);
    await Promise.all(
      slice.map(async (idx) => {
        const customer = customers[idx % customers.length];
        const restaurant = restaurants[idx % restaurants.length];
        const orderRes = await httpJson(`${cfg.baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${customer.token}`,
            'idempotency-key': `sim-${startedAt}-${idx}`,
          },
          body: {
            restaurant_id: restaurant.id,
            items: [{ name: 'Simulator Meal', quantity: 1, price: 200 }],
            delivery_lat: cfg.centerLat + (Math.random() - 0.5) * 0.03,
            delivery_lng: cfg.centerLng + (Math.random() - 0.5) * 0.03,
          },
        });
        if (orderRes.status !== 201) return;
        createdCount += 1;
        const orderId = orderRes.body.id;

        const rawWebhook = JSON.stringify({
          id: `sim-pay-${startedAt}-${idx}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: orderRes.body.total },
        });
        const payRes = await httpJson(`${cfg.baseUrl}/api/payments/webhook`, {
          method: 'POST',
          rawBody: rawWebhook,
          headers: { 'x-signature': signWebhook(rawWebhook, cfg.webhookSecret) },
        });
        if (payRes.status === 200) paidCount += 1;

        const readyRes = await httpJson(`${cfg.baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { authorization: `Bearer ${restaurant.token}` },
          body: { status: 'READY' },
        });
        if (readyRes.status === 200) {
          readyCount += 1;
          readyAtByOrder.set(orderId, Date.now());
        }
      })
    );
  }

  // 3. Simulate rider movement pings + poll & accept/ignore offers
  const maxRounds = 12;
  for (let round = 0; round < maxRounds && acceptedOffersCount < readyCount; round += 1) {
    await Promise.all(
      riders.map(async (rider, idx) => {
        const lat = cfg.centerLat + Math.sin(round * 0.3 + idx) * 0.015;
        const lng = cfg.centerLng + Math.cos(round * 0.3 + idx) * 0.015;

        await httpJson(`${cfg.baseUrl}/api/riders/${rider.id}/location`, {
          method: 'POST',
          headers: { authorization: `Bearer ${rider.token}` },
          body: { lat, lng },
        });

        const offersRes = await httpJson(`${cfg.baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { authorization: `Bearer ${rider.token}` },
        });
        if (offersRes.status !== 200 || !Array.isArray(offersRes.body.offers)) return;

        for (const offer of offersRes.body.offers) {
          if (seenOfferActions.has(offer.offer_id)) continue;
          seenOfferActions.add(offer.offer_id);
          ordersOffered.add(offer.order_id);

          if (Math.random() > cfg.acceptProbability) {
            ignoredOffersCount += 1;
            ordersIgnored.add(offer.order_id);
            continue;
          }

          const acceptRes = await httpJson(
            `${cfg.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${rider.token}` },
            }
          );

          if (acceptRes.status === 200) {
            acceptedOffersCount += 1;
            const assignedSet = orderAssignments.get(offer.order_id) || new Set();
            assignedSet.add(rider.id);
            orderAssignments.set(offer.order_id, assignedSet);
            if (assignedSet.size > 1) {
              duplicateAssignments += 1;
            }
            const load = (riderLoads.get(rider.id) || 0) + 1;
            riderLoads.set(rider.id, load);
            if (load > rider.capacity) {
              capacityViolations += 1;
            }
            const readyAt = readyAtByOrder.get(offer.order_id);
            if (readyAt) {
              assignmentLatenciesMs.push(Date.now() - readyAt);
            }
          }
        }
      })
    );

    await sleep(1000);
  }

  assignmentLatenciesMs.sort((a, b) => a - b);
  const percentile = (arr, p) =>
    arr.length === 0 ? null : arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];

  const ordersAcceptedCount = orderAssignments.size;
  const ordersIgnoredOnlyCount = Array.from(ordersIgnored).filter(
    (orderId) => !orderAssignments.has(orderId)
  ).length;
  const ordersOfferedNotAcceptedCount = Array.from(ordersOffered).filter(
    (orderId) => !orderAssignments.has(orderId)
  ).length;
  const ordersUnassignedCount = readyCount - ordersAcceptedCount;
  const ordersNeverOfferedInWindow = Math.max(0, readyCount - ordersOffered.size);

  const summary = {
    durationMs: Date.now() - startedAt,
    ordersRequested: cfg.orders,
    ordersCreated: createdCount,
    ordersPaid: paidCount,
    ordersReady: readyCount,
    ordersAccepted: ordersAcceptedCount,
    ordersUnassigned: ordersUnassignedCount,
    ordersOfferedNotAccepted: ordersOfferedNotAcceptedCount,
    ordersIgnoredNotAccepted: ordersIgnoredOnlyCount,
    ordersNeverOfferedInWindow,
    offersAccepted: acceptedOffersCount,
    offersIgnoredForExpiry: ignoredOffersCount,
    assignmentSuccessRate:
      readyCount > 0 ? Number((ordersAcceptedCount / readyCount).toFixed(4)) : 0,
    duplicateAssignments,
    capacityViolations,
    dispatchLatencyMs: {
      p50: percentile(assignmentLatenciesMs, 0.5),
      p95: percentile(assignmentLatenciesMs, 0.95),
      max: assignmentLatenciesMs.length > 0 ? assignmentLatenciesMs[assignmentLatenciesMs.length - 1] : null,
    },
  };

  console.log('SIMULATOR_SUMMARY:', JSON.stringify(summary, null, 2));

  if (duplicateAssignments > 0 || capacityViolations > 0) {
    process.exitCode = 1;
  }
}

runSimulator().catch((error) => {
  console.error('Simulator failed:', error.message);
  process.exit(1);
});
