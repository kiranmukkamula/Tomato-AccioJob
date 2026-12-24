'use strict';

const crypto = require('node:crypto');
const EventEmitter = require('node:events');

function createTestEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    PORT: 0,
    DATABASE_URL: 'postgres://localhost:5432/tomato_test',
    REDIS_URL: 'redis://localhost:6379',
    PG_POOL_MAX_API: 8,
    PG_POOL_MAX_WORKER: 4,
    JWT_SECRET: 'jest-test-jwt-secret-12345',
    WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    ENABLE_EVAL_HOOKS: true,
    OFFLINE_TIMEOUT_SECONDS: 60,
    OFFER_EXPIRY_SECONDS: 30,
    WORKER_HEARTBEAT_INTERVAL_MS: 5000,
    WORKER_HEARTBEAT_TTL_SECONDS: 15,
    LLM_API_KEY: '',
    ...overrides,
  };
}

function createFakeQueue() {
  const jobs = new Map();
  return {
    jobs,
    add: async (name, data, opts = {}) => {
      const id = opts.jobId || crypto.randomUUID();
      if (!jobs.has(id)) {
        jobs.set(id, { id, name, data, opts, remove: async () => { jobs.delete(id); } });
      }
      return jobs.get(id);
    },
    getJob: async (id) => jobs.get(id) || null,
    close: async () => {},
  };
}

function createFakeRedis() {
  const geo = new Map();
  const lastSeen = new Map();
  const online = new Map();
  const subscriber = new EventEmitter();
  const subscribeCalls = [];
  const unsubscribeCalls = [];
  const activeSubs = new Set();
  let failPipeline = false;

  subscriber.subscribe = async (...channels) => {
    for (const ch of channels) {
      subscribeCalls.push(ch);
      activeSubs.add(ch);
    }
  };
  subscriber.unsubscribe = async (...channels) => {
    for (const ch of channels) {
      unsubscribeCalls.push(ch);
      activeSubs.delete(ch);
    }
  };

  const client = {
    geo,
    lastSeen,
    online,
    subscriber,
    subscribeCalls,
    unsubscribeCalls,
    activeSubs,
    setFailPipeline: (v) => { failPipeline = v; },
    flushAll: () => { geo.clear(); lastSeen.clear(); online.clear(); },
    ping: async () => 'PONG',
    get: async () => JSON.stringify({ pid: 1, lastBeatAt: new Date().toISOString() }),
    publish: async (channel, message) => {
      if (activeSubs.has(channel)) {
        subscriber.emit('message', channel, message);
      }
      return activeSubs.has(channel) ? 1 : 0;
    },
    geosearch: async () => Array.from(geo.keys()),
    zrangebyscore: async (_key, _min, max) => {
      const maxNum = Number(max);
      return Array.from(lastSeen.entries())
        .filter(([, score]) => score <= maxNum)
        .map(([id]) => id);
    },
    pipeline: () => {
      const ops = [];
      const pipe = {
        geoadd: (_k, lng, lat, id) => { ops.push(() => geo.set(id, { lng, lat })); return pipe; },
        zadd: (_k, score, id) => { ops.push(() => lastSeen.set(id, Number(score))); return pipe; },
        set: (k, val, _ex, ttl) => { ops.push(() => online.set(k, { val, ttl: Number(ttl) })); return pipe; },
        zrem: (k, ...ids) => {
          ops.push(() => ids.forEach((id) => (k.includes('geo') ? geo.delete(id) : lastSeen.delete(id))));
          return pipe;
        },
        del: (k) => { ops.push(() => online.delete(k)); return pipe; },
        exec: async () => {
          if (failPipeline) return [[new Error('Redis unavailable'), null]];
          return ops.map((fn) => { fn(); return [null, 'OK']; });
        },
      };
      return pipe;
    },
  };

  return client;
}

function createFakePg() {
  let state = {
    users: new Map(),
    restaurants: new Map(),
    riders: new Map(),
    orders: new Map(),
    order_status_history: [],
    dispatch_offers: new Map(),
    dispatch_outbox: [],
    idempotency_keys: new Map(),
    payment_events: new Map(),
  };
  let nextOutboxId = 1;
  let lockChain = Promise.resolve();

  function clone(s) {
    return {
      users: new Map(Array.from(s.users, ([k, v]) => [k, { ...v }])),
      restaurants: new Map(Array.from(s.restaurants, ([k, v]) => [k, { ...v }])),
      riders: new Map(Array.from(s.riders, ([k, v]) => [k, { ...v }])),
      orders: new Map(Array.from(s.orders, ([k, v]) => [k, { ...v }])),
      order_status_history: s.order_status_history.map((h) => ({ ...h })),
      dispatch_offers: new Map(Array.from(s.dispatch_offers, ([k, v]) => [k, { ...v }])),
      dispatch_outbox: s.dispatch_outbox.map((o) => ({
        ...o,
        payload: { ...o.payload, excludedRiderIds: [...(o.payload.excludedRiderIds || [])] },
      })),
      idempotency_keys: new Map(Array.from(s.idempotency_keys, ([k, v]) => [k, { ...v }])),
      payment_events: new Map(Array.from(s.payment_events, ([k, v]) => [k, { ...v }])),
    };
  }

  async function exec(db, sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s === 'SELECT 1 AS ok') return { rows: [{ ok: 1 }], rowCount: 1 };
    if (s.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };

    // USERS
    if (s.startsWith('SELECT id FROM users WHERE email =')) {
      const u = Array.from(db.users.values()).find((x) => x.email === params[0]);
      return { rows: u ? [{ id: u.id }] : [], rowCount: u ? 1 : 0 };
    }
    if (s.startsWith('SELECT id, role, name, email, password_hash')) {
      const u = Array.from(db.users.values()).find((x) => x.email === params[0]);
      return { rows: u ? [{ ...u }] : [], rowCount: u ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO users')) {
      const id = crypto.randomUUID();
      const row = { id, role: params[0], name: params[1], email: params[2], password_hash: params[3], created_at: new Date().toISOString() };
      db.users.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('DELETE FROM users WHERE id = ANY')) {
      params[0].forEach((id) => db.users.delete(id));
      return { rows: [], rowCount: params[0].length };
    }

    // RESTAURANTS
    if (s.startsWith('SELECT id FROM restaurants WHERE owner_user_id =')) {
      const r = Array.from(db.restaurants.values()).find((x) => x.owner_user_id === params[0]);
      return { rows: r ? [{ id: r.id }] : [], rowCount: r ? 1 : 0 };
    }
    if (s.startsWith('SELECT id FROM restaurants WHERE id =')) {
      const r = db.restaurants.get(params[0]);
      return { rows: r ? [{ id: r.id }] : [], rowCount: r ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO restaurants')) {
      const id = crypto.randomUUID();
      const row = { id, owner_user_id: params[0], name: params[1], lat: params[2], lng: params[3] };
      db.restaurants.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('DELETE FROM restaurants WHERE id = ANY')) {
      params[0].forEach((id) => db.restaurants.delete(id));
      return { rows: [], rowCount: params[0].length };
    }

    // RIDERS
    if (s.startsWith('SELECT id FROM riders WHERE user_id =')) {
      const r = Array.from(db.riders.values()).find((x) => x.user_id === params[0]);
      return { rows: r ? [{ id: r.id }] : [], rowCount: r ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO riders')) {
      const id = crypto.randomUUID();
      const isEval = s.includes('TRUE, NOW()');
      const nowIso = new Date().toISOString();
      const row = {
        id,
        user_id: params[0],
        capacity: params[1],
        active_load: 0,
        pending_offers_count: 0,
        is_online: isEval,
        last_seen_at: isEval ? nowIso : null,
        last_seen_ms: isEval ? Date.now() : null,
        lat: params[2],
        lng: params[3],
      };
      db.riders.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE riders SET lat =')) {
      const [riderId, lat, lng, pingIso, isFresh] = params;
      const r = db.riders.get(riderId);
      if (!r) return { rows: [], rowCount: 0 };
      const pingMs = Date.parse(pingIso);
      if (r.last_seen_ms !== null && r.last_seen_ms > pingMs) return { rows: [], rowCount: 0 };
      r.lat = lat;
      r.lng = lng;
      r.last_seen_at = pingIso;
      r.last_seen_ms = pingMs;
      if (isFresh) r.is_online = true;
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE riders SET is_online = FALSE')) {
      const cutoffMs = params[0] ? Date.parse(params[0]) : 0;
      if (s.includes('id = ANY')) {
        params[0].forEach((id) => { const r = db.riders.get(id); if (r) r.is_online = false; });
        return { rows: [], rowCount: params[0].length };
      }
      const out = [];
      for (const r of db.riders.values()) {
        if (r.is_online && (r.last_seen_ms === null || r.last_seen_ms <= cutoffMs)) {
          r.is_online = false;
          out.push({ id: r.id });
        }
      }
      return { rows: out, rowCount: out.length };
    }
    if (s.startsWith('SELECT id, lat, lng, EXTRACT(EPOCH FROM last_seen_at)')) {
      const cutoffMs = Date.parse(params[0]);
      const rows = Array.from(db.riders.values())
        .filter((r) => r.is_online && r.last_seen_ms !== null && r.last_seen_ms > cutoffMs && r.lat !== null && r.lng !== null)
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith('SELECT id FROM riders WHERE id = ANY') && s.includes('is_online = FALSE')) {
      const [ids, cutoffIso] = params;
      const cutoffMs = Date.parse(cutoffIso);
      const rows = ids
        .map((id) => db.riders.get(id))
        .filter((r) => !r || !r.is_online || r.last_seen_ms === null || r.last_seen_ms <= cutoffMs)
        .map((r, i) => ({ id: r ? r.id : ids[i] }));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith('SELECT id FROM riders WHERE id = ANY')) {
      const rows = params[0].filter((id) => db.riders.has(id)).map((id) => ({ id }));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith('SELECT id, lat, lng, is_online, last_seen_at FROM riders WHERE id =') || s.startsWith('SELECT * FROM riders WHERE id =') || s.startsWith('SELECT id FROM riders WHERE id =')) {
      const r = db.riders.get(params[0]);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }
    if (s.startsWith('UPDATE riders SET pending_offers_count = pending_offers_count + 1')) {
      const r = db.riders.get(params[0]);
      if (!r) return { rows: [], rowCount: 0 };
      if (r.active_load + r.pending_offers_count + 1 > r.capacity) {
        const e = new Error('chk_rider_capacity_limit violated');
        e.code = '23514';
        throw e;
      }
      r.pending_offers_count += 1;
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE riders SET pending_offers_count = pending_offers_count - 1, active_load = active_load + 1')) {
      const r = db.riders.get(params[0]);
      if (!r || r.pending_offers_count <= 0) return { rows: [], rowCount: 0 };
      r.pending_offers_count -= 1;
      r.active_load += 1;
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE riders SET pending_offers_count = pending_offers_count - 1')) {
      const r = db.riders.get(params[0]);
      if (!r || r.pending_offers_count <= 0) return { rows: [], rowCount: 0 };
      r.pending_offers_count -= 1;
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE riders SET active_load = active_load - 1')) {
      const r = db.riders.get(params[0]);
      if (!r || r.active_load <= 0) return { rows: [], rowCount: 0 };
      r.active_load -= 1;
      return { rows: [{ ...r }], rowCount: 1 };
    }
    if (s.startsWith('DELETE FROM riders WHERE id = ANY')) {
      params[0].forEach((id) => db.riders.delete(id));
      return { rows: [], rowCount: params[0].length };
    }

    // IDEMPOTENCY
    if (s.startsWith('SELECT request_hash, status_code, response_body FROM idempotency_keys')) {
      const row = db.idempotency_keys.get(`${params[0]}|${params[1]}|${params[2]}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO idempotency_keys')) {
      const row = {
        actor_id: params[0], endpoint: params[1], key: params[2],
        request_hash: params[3], status_code: params[4], response_body: JSON.parse(params[5]),
      };
      db.idempotency_keys.set(`${params[0]}|${params[1]}|${params[2]}`, row);
      return { rows: [row], rowCount: 1 };
    }

    // ORDERS
    if (s.startsWith('INSERT INTO orders')) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const row = {
        id,
        customer_id: params[0],
        restaurant_id: params[1],
        rider_id: null,
        status: params[2],
        payment_status: params[3],
        total: String(params[4]),
        items: JSON.parse(params[5]),
        delivery_lat: params[6],
        delivery_lng: params[7],
        delay_reason: null,
        version: 1,
        placed_at: now, accepted_at: null, ready_at: null, assigned_at: null,
        picked_up_at: null, delivered_at: null, cancelled_at: null,
        created_at: now, updated_at: now,
      };
      db.orders.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.includes('FROM orders o LEFT JOIN restaurants r') && s.includes('WHERE o.rider_id =')) {
      const rows = Array.from(db.orders.values())
        .filter((o) => o.rider_id === params[0] && (o.status === params[1] || o.status === params[2]))
        .map((o) => {
          const r = db.restaurants.get(o.restaurant_id) || {};
          return { ...o, restaurant_lat: r.lat ?? null, restaurant_lng: r.lng ?? null };
        });
      return { rows, rowCount: rows.length };
    }
    if (s.includes('FROM orders o LEFT JOIN restaurants r')) {
      const o = db.orders.get(params[0]);
      if (!o) return { rows: [], rowCount: 0 };
      const r = db.restaurants.get(o.restaurant_id) || {};
      const rd = o.rider_id ? db.riders.get(o.rider_id) || {} : {};
      return {
        rows: [{
          ...o,
          restaurant_name: r.name ?? null,
          restaurant_lat: r.lat ?? null,
          restaurant_lng: r.lng ?? null,
          rider_lat: rd.lat ?? null,
          rider_lng: rd.lng ?? null,
          rider_is_online: rd.is_online ?? null,
          rider_last_seen_at: rd.last_seen_at ?? null,
        }],
        rowCount: 1,
      };
    }
    if (s.startsWith('SELECT o.id, o.status, o.rider_id, r.lat AS restaurant_lat')) {
      const o = db.orders.get(params[0]);
      if (!o) return { rows: [], rowCount: 0 };
      const r = db.restaurants.get(o.restaurant_id) || {};
      return { rows: [{ id: o.id, status: o.status, rider_id: o.rider_id, restaurant_lat: r.lat, restaurant_lng: r.lng }], rowCount: 1 };
    }
    if (s.startsWith('SELECT * FROM orders WHERE id =')) {
      const o = db.orders.get(params[0]);
      return { rows: o ? [{ ...o }] : [], rowCount: o ? 1 : 0 };
    }
    if (s.startsWith('UPDATE orders SET payment_status =')) {
      const o = db.orders.get(params[2]);
      if (!o || o.status !== params[3]) return { rows: [], rowCount: 0 };
      o.payment_status = params[0];
      o.status = params[1];
      o.accepted_at = new Date().toISOString();
      o.version += 1;
      return { rows: [{ ...o }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE orders SET rider_id =')) {
      const o = db.orders.get(params[1]);
      if (!o || o.status !== params[2] || o.rider_id !== null) return { rows: [], rowCount: 0 };
      o.rider_id = params[0];
      o.assigned_at = new Date().toISOString();
      o.delay_reason = null;
      o.version += 1;
      return { rows: [{ ...o }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE orders SET delay_reason = NULL')) {
      const o = db.orders.get(params[0]);
      if (o) o.delay_reason = null;
      return { rows: [], rowCount: o ? 1 : 0 };
    }
    if (s.startsWith("UPDATE orders SET delay_reason = 'NO_RIDER_AVAILABLE'")) {
      const o = db.orders.get(params[0]);
      if (o) o.delay_reason = 'NO_RIDER_AVAILABLE';
      return { rows: [], rowCount: o ? 1 : 0 };
    }
    if (s.startsWith('UPDATE orders SET status =')) {
      const o = db.orders.get(params[1]);
      if (!o || o.status !== params[2]) return { rows: [], rowCount: 0 };
      o.status = params[0];
      const now = new Date().toISOString();
      if (params[0] === 'ACCEPTED') o.accepted_at = now;
      if (params[0] === 'READY') o.ready_at = now;
      if (params[0] === 'PICKED_UP') o.picked_up_at = now;
      if (params[0] === 'DELIVERED') o.delivered_at = now;
      if (params[0] === 'CANCELLED') o.cancelled_at = now;
      o.version += 1;
      return { rows: [{ ...o }], rowCount: 1 };
    }

    // HISTORY
    if (s.startsWith('INSERT INTO order_status_history')) {
      db.order_status_history.push({
        order_id: params[0],
        from_status: s.includes('NULL') ? null : params[1],
        to_status: s.includes('NULL') ? params[1] : params[2],
        note: params[params.length - 1],
        created_at: new Date().toISOString(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM order_status_history')) {
      const rows = db.order_status_history.filter((h) => h.order_id === params[0]);
      return { rows, rowCount: rows.length };
    }

    // OFFERS
    if (s.includes('FILTER (WHERE status =')) {
      const rows = Array.from(db.dispatch_offers.values()).filter((o) => o.order_id === params[0]);
      return {
        rows: [{
          expired_count: rows.filter((o) => o.status === 'EXPIRED').length,
          rejected_count: rows.filter((o) => o.status === 'REJECTED').length,
          pending_count: rows.filter((o) => o.status === 'PENDING').length,
        }],
        rowCount: 1,
      };
    }
    if (s.startsWith('SELECT id, rider_id FROM dispatch_offers')) {
      const rows = Array.from(db.dispatch_offers.values()).filter((o) => o.order_id === params[0] && o.status === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith('SELECT id FROM dispatch_offers WHERE order_id =')) {
      const rows = Array.from(db.dispatch_offers.values()).filter((o) => o.order_id === params[0] && o.status === params[1]);
      return { rows: rows.map((r) => ({ id: r.id })), rowCount: rows.length };
    }
    if (s.startsWith('SELECT DISTINCT rider_id FROM dispatch_offers')) {
      const ids = Array.from(new Set(
        Array.from(db.dispatch_offers.values())
          .filter((o) => o.order_id === params[0] && (o.status === params[1] || o.status === params[2]))
          .map((o) => o.rider_id)
      ));
      return { rows: ids.map((id) => ({ rider_id: id })), rowCount: ids.length };
    }
    if (s.startsWith('SELECT id AS offer_id, order_id FROM dispatch_offers')) {
      const nowMs = Date.now();
      const rows = Array.from(db.dispatch_offers.values())
        .filter((o) => o.rider_id === params[0] && o.status === params[1] && Date.parse(o.expires_at) > nowMs)
        .map((o) => ({ offer_id: o.id, order_id: o.order_id }));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith('SELECT id FROM dispatch_offers WHERE status =')) {
      const nowMs = Date.now();
      const rows = Array.from(db.dispatch_offers.values())
        .filter((o) => o.status === params[0] && Date.parse(o.expires_at) <= nowMs)
        .map((o) => ({ id: o.id }));
      return { rows, rowCount: rows.length };
    }
    if (s.includes('FROM dispatch_offers WHERE id =')) {
      const o = db.dispatch_offers.get(params[0]);
      return { rows: o ? [{ ...o }] : [], rowCount: o ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO dispatch_offers')) {
      const hasPending = Array.from(db.dispatch_offers.values()).some((o) => o.order_id === params[0] && o.status === 'PENDING');
      if (hasPending) {
        const e = new Error('uq_pending_offer_per_order violation');
        e.code = '23505';
        throw e;
      }
      const id = crypto.randomUUID();
      const row = { id, order_id: params[0], rider_id: params[1], status: params[2], expires_at: params[3], resolved_at: null };
      db.dispatch_offers.set(id, row);
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE dispatch_offers SET status =') && s.includes('WHERE order_id =')) {
      const updated = [];
      for (const o of db.dispatch_offers.values()) {
        if (o.order_id === params[1] && o.status === params[2]) {
          o.status = params[0];
          o.resolved_at = new Date().toISOString();
          updated.push({ rider_id: o.rider_id });
        }
      }
      return { rows: updated, rowCount: updated.length };
    }
    if (s.startsWith('UPDATE dispatch_offers SET status =')) {
      const o = db.dispatch_offers.get(params[1]);
      if (!o || o.status !== params[2]) return { rows: [], rowCount: 0 };
      o.status = params[0];
      o.resolved_at = new Date().toISOString();
      return { rows: [{ ...o }], rowCount: 1 };
    }

    // OUTBOX
    if (s.startsWith('INSERT INTO dispatch_outbox')) {
      const id = String(nextOutboxId++);
      const delaySec = params.length >= 5 ? Number(params[4]) : 0;
      db.dispatch_outbox.push({
        id,
        event_type: params[0],
        order_id: params[1],
        payload: JSON.parse(params[2]),
        status: params[3],
        attempts: 0,
        next_attempt_at_ms: Date.now() + delaySec * 1000,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (s.startsWith('SELECT id, event_type, order_id, payload, attempts FROM dispatch_outbox')) {
      const nowMs = Date.now();
      const rows = db.dispatch_outbox
        .filter((o) => o.status === params[0] && o.next_attempt_at_ms <= nowMs)
        .slice(0, params[1]);
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (s.startsWith('SELECT id FROM dispatch_outbox WHERE order_id =')) {
      const found = db.dispatch_outbox.find((o) => o.order_id === params[0] && o.status === params[1] && o.event_type === 'ORDER_RETRY');
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
    }
    if (s.startsWith('UPDATE dispatch_outbox SET status =')) {
      const row = db.dispatch_outbox.find((o) => o.id === String(params[1]));
      if (row) row.status = params[0];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('UPDATE dispatch_outbox SET attempts =')) {
      const row = db.dispatch_outbox.find((o) => o.id === String(params[0]));
      if (row) { row.attempts += 1; row.last_error = params[1]; }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // PAYMENTS
    if (s.startsWith('INSERT INTO payment_events')) {
      if (db.payment_events.has(params[0])) return { rows: [], rowCount: 0 };
      db.payment_events.set(params[0], { event_id: params[0], order_id: params[1], event_type: params[2], amount: params[3] });
      return { rows: [{ event_id: params[0] }], rowCount: 1 };
    }
    if (s.startsWith('SELECT COUNT(*)::int AS payment_count FROM payment_events')) {
      const count = Array.from(db.payment_events.values()).filter((p) => p.order_id === params[0]).length;
      return { rows: [{ payment_count: count }], rowCount: 1 };
    }

    throw new Error('Unhandled SQL in fake PG: ' + s);
  }

  return {
    getState: () => state,
    query: (sql, params) => exec(state, sql, params),
    connect: async () => {
      let release;
      const myTurn = lockChain;
      lockChain = new Promise((r) => { release = r; });
      await myTurn;
      let txDb = null;
      return {
        query: async (sql, params) => {
          const t = sql.trim();
          if (t === 'BEGIN') { txDb = clone(state); return { rows: [], rowCount: 0 }; }
          if (t === 'COMMIT') { state = txDb; txDb = null; return { rows: [], rowCount: 0 }; }
          if (t === 'ROLLBACK') { txDb = null; return { rows: [], rowCount: 0 }; }
          return exec(txDb || state, sql, params);
        },
        release: () => release(),
      };
    },
  };
}

module.exports = {
  createTestEnv,
  createFakeQueue,
  createFakeRedis,
  createFakePg,
};
