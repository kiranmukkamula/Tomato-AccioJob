'use strict';

require('dotenv').config();
const { z } = require('zod');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  PG_POOL_MAX_API: z.coerce.number().int().min(1).max(50).default(8),
  PG_POOL_MAX_WORKER: z.coerce.number().int().min(1).max(50).default(4),

  JWT_SECRET: z.string().min(8, 'JWT_SECRET must be at least 8 characters').default('dev-jwt-secret-change-me'),
  WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),

  ENABLE_EVAL_HOOKS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  OFFLINE_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(600).default(60),
  OFFER_EXPIRY_SECONDS: z.coerce.number().int().min(5).max(300).default(30),
  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1000).max(30000).default(5000),
  WORKER_HEARTBEAT_TTL_SECONDS: z.coerce.number().int().min(5).max(120).default(15),

  LLM_API_KEY: z.string().optional().default(''),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV === 'production') {
    if (env.JWT_SECRET === 'dev-jwt-secret-change-me' || env.JWT_SECRET.length < 16) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'Production JWT_SECRET must be explicitly set to a strong value (min 16 characters)',
      });
    }
  }
});

function loadEnv() {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return Object.freeze(parsed.data);
}

module.exports = { loadEnv, envSchema };
