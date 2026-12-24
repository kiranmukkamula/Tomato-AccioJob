'use strict';

const openapiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Food-Delivery Backend API',
    version: '1.0.0',
    description:
      'Modular Node.js/Express REST API + BullMQ async dispatch worker backed by PostgreSQL (authoritative) and Redis (GEO, BullMQ, Pub/Sub).',
  },
  servers: [
    { url: 'http://localhost:8080', description: 'Local development server' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Request validation failed' },
              details: {
                description: 'Optional field-level validation or conflict details',
              },
            },
          },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['UNPAID', 'PAID'] },
          total: { type: 'number', example: 350 },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'quantity', 'price'],
              properties: {
                name: { type: 'string' },
                quantity: { type: 'integer', minimum: 1 },
                price: { type: 'number', exclusiveMinimum: 0 },
              },
            },
          },
          delivery_lat: { type: 'number' },
          delivery_lng: { type: 'number' },
          delay_reason: { type: 'string', nullable: true },
          version: { type: 'integer' },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id', 'items', 'delivery_lat', 'delivery_lng'],
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['name', 'quantity', 'price'],
              properties: {
                name: { type: 'string', example: 'Biryani' },
                quantity: { type: 'integer', minimum: 1, maximum: 50, example: 2 },
                price: { type: 'number', exclusiveMinimum: 0, example: 150 },
              },
            },
          },
          delivery_lat: { type: 'number', minimum: -90, maximum: 90, example: 12.98 },
          delivery_lng: { type: 'number', minimum: -180, maximum: 180, example: 77.60 },
        },
      },
      EtaObject: {
        type: 'object',
        properties: {
          available: { type: 'boolean' },
          is_estimate: { type: 'boolean', example: true },
          phase: { type: 'string', example: 'PICKUP_AND_DELIVERY' },
          distance_km: { type: 'number', example: 3.45 },
          eta_seconds: { type: 'integer', example: 645 },
          eta_minutes: { type: 'integer', example: 11 },
          estimated_arrival_at: { type: 'string', format: 'date-time' },
          speed_kmh_assumed: { type: 'number', example: 25 },
          road_detour_factor: { type: 'number', example: 1.3 },
        },
      },
    },
    responses: {
      BadRequest: {
        description: 'Validation or malformed request error',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      },
      Unauthorized: {
        description: 'Missing, invalid, or expired JWT / invalid webhook signature',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      },
      Forbidden: {
        description: 'Authenticated role or actor does not have permission',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      },
      NotFound: {
        description: 'Resource not found',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      },
      Conflict: {
        description: 'Illegal transition, idempotency conflict, expired offer, or concurrent conflict',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      },
      TooManyRequests: {
        description: 'Rate limit exceeded',
        headers: {
          'Retry-After': { schema: { type: 'integer' }, description: 'Seconds to wait before retry' },
        },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'API process liveness check',
        responses: {
          200: { description: 'API process is alive' },
        },
      },
    },
    '/health/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness check (API, PostgreSQL, Redis, and Worker heartbeat)',
        responses: {
          200: { description: 'All components healthy' },
          503: { description: 'One or more dependencies degraded/down' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin user',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'], default: 'customer' },
                  restaurantName: { type: 'string' },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', minimum: 1, maximum: 20 },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'User created with JWT token' },
          400: { $ref: '#/components/responses/BadRequest' },
          409: { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate with email and password and receive a JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated with JWT token' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Return current authenticated user claims',
        security: [{ bearerAuth: [] }],
        responses: {
          200: { description: 'Authenticated user info' },
          401: { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluator'],
        summary: 'Create evaluation riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        description:
          'Creates actors atomically in PostgreSQL, initializes riders in Redis GEO + online TTL (retries up to 2x; compensates PG rows on failure), and returns IDs and JWT tokens.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', minimum: 0, maximum: 500, example: 5 },
                  restaurants: { type: 'integer', minimum: 0, maximum: 200, example: 2 },
                  customers: { type: 'integer', minimum: 0, maximum: 500, example: 3 },
                  near: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      lat: { type: 'number', example: 12.9716 },
                      lng: { type: 'number', example: 77.5946 },
                    },
                  },
                  rider_capacity: { type: 'integer', minimum: 1, maximum: 20, default: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: 'Actors created and initialized',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers'],
                  properties: {
                    riders: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token', 'capacity'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                          capacity: { type: 'integer' },
                        },
                      },
                    },
                    restaurants: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                        },
                      },
                    },
                    customers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          404: { description: 'Evaluation hooks disabled (ENABLE_EVAL_HOOKS=false)' },
          503: { description: 'Redis initialization failed; PG actors compensated' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (customer role only)',
        description:
          'Total is always calculated on the server from item prices and quantities. Repeated requests with the same Idempotency-Key and payload return the original order; reusing a key with a different payload returns 409.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Unique client-supplied idempotency key per logical order creation',
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateOrderRequest' } } },
        },
        responses: {
          201: {
            description: 'Order created (or replayed for identical Idempotency-Key)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
          409: { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Fetch order details (owning customer, restaurant, assigned rider, or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status according to the state machine and role permissions',
        description:
          'Legal flow: PLACED -> ACCEPTED (requires PAID payment_status) -> READY (creates dispatch_outbox event) -> PICKED_UP -> DELIVERED. Cancellation rules: PLACED/ACCEPTED/READY by customer/restaurant/admin; PICKED_UP -> CANCELLED by admin only.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                  note: { type: 'string', maxLength: 250 },
                },
              },
            },
          },
        },
        responses: {
          200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
          409: { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Live order tracking via Server-Sent Events (SSE)',
        description:
          'Emits SSE events on order:<orderId>:events multiplexed over a single shared Redis Pub/Sub subscriber. Sends immediate order_snapshot (including on Last-Event-ID reconnect), rider_location, order_status, eta_update, and 20s `: heartbeat` comments.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          200: {
            description: 'SSE stream (events: order_snapshot, rider_location, order_status, eta_update)',
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
              },
            },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider location (rider owns ID or admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', minimum: -90, maximum: 90, example: 12.9716 },
                  lng: { type: 'number', minimum: -180, maximum: 180, example: 77.5946 },
                  timestamp: { description: 'Optional Unix ms timestamp or ISO datetime string' },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Location persisted in PostgreSQL and synced to Redis GEO (best effort)' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active PENDING non-expired dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          200: {
            description: 'Pending offers list',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['offers'],
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['offer_id', 'order_id'],
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept a dispatch offer (canonical row locking, exact-once capacity conversion)',
        description:
          'If accepted after expiry timestamp, immediately executes expiry cleanup, releases reserved capacity, schedules retry dispatch, and returns 409 OFFER_EXPIRED.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          200: { description: 'Offer accepted and order assigned to rider' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
          409: { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed and idempotent payment webhook (HMAC-SHA256 over raw body)',
        description:
          'Verify X-Signature: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Deployment secret: `whsec_aiopen_r2_test`. Rejects stale timestamps (>300s), forged signatures, and mismatched payment amounts. Deduplicates by event `id` in `payment_events`.',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735000000,v1=abcdef...' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_123' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', example: 350 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Webhook processed (or duplicate acknowledged idempotently)' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          404: { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Answer customer order questions strictly from real DB tool calls',
        description:
          'Calls get_order_details, get_rider_location, get_order_timeline, and get_delay_reason. Uses optional LLM phrasing if LLM_API_KEY is configured, with automatic deterministic fallback. Rate-limited (default 20 req / 60s).',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', minLength: 1, maxLength: 500, example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Grounded answer and delay classification',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    order_id: { type: 'string', format: 'uuid' },
                    answer: { type: 'string' },
                    source: { type: 'string', enum: ['deterministic_fallback', 'llm_tool_grounded'] },
                    delay_classification: {
                      type: 'object',
                      properties: {
                        category: {
                          type: 'string',
                          enum: [
                            'RESTAURANT_PREPARATION_DELAY',
                            'NO_RIDER_AVAILABLE',
                            'RIDER_ASSIGNMENT_DELAY',
                            'RIDER_TRAVEL_DELAY',
                            'PAYMENT_DELAY',
                            'UNKNOWN',
                          ],
                        },
                        delayed: { type: 'boolean' },
                        reason: { type: 'string' },
                        evidence: { type: 'array', items: { type: 'string' } },
                      },
                    },
                    tools_called: { type: 'array', items: { type: 'string' } },
                    data: {
                      type: 'object',
                      properties: {
                        eta: { $ref: '#/components/schemas/EtaObject' },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          404: { $ref: '#/components/responses/NotFound' },
          429: { $ref: '#/components/responses/TooManyRequests' },
        },
      },
    },
  },
};

module.exports = { openapiSpec };
