'use strict';

const { ZodError } = require('zod');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

function formatErrorResponse(code, message, details) {
  const error = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { error };
}

function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, err.details));
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    }));
    return res
      .status(400)
      .json(formatErrorResponse('VALIDATION_ERROR', 'Request validation failed', details));
  }

  if (err && err.type === 'entity.parse.failed') {
    return res
      .status(400)
      .json(formatErrorResponse('INVALID_JSON', 'Request body contains invalid JSON'));
  }

  if (err && (err.name === 'JsonWebTokenError' || err.name === 'NotBeforeError')) {
    return res
      .status(401)
      .json(formatErrorResponse('INVALID_TOKEN', 'Invalid authentication token'));
  }

  if (err && err.name === 'TokenExpiredError') {
    return res
      .status(401)
      .json(formatErrorResponse('TOKEN_EXPIRED', 'Authentication token has expired'));
  }

  // PostgreSQL unique violation
  if (err && err.code === '23505') {
    return res
      .status(409)
      .json(formatErrorResponse('DUPLICATE_RESOURCE', 'A resource with the same unique value already exists'));
  }

  // PostgreSQL invalid UUID / input syntax
  if (err && err.code === '22P02') {
    return res
      .status(400)
      .json(formatErrorResponse('INVALID_INPUT', 'Invalid identifier or input format'));
  }

  // PostgreSQL check constraint violation
  if (err && err.code === '23514') {
    return res
      .status(409)
      .json(formatErrorResponse('CONSTRAINT_VIOLATION', 'Operation violates a database constraint'));
  }

  logger.error('Unhandled request error', {
    method: req.method,
    path: req.originalUrl,
    error: err ? err.message : 'Unknown error',
    stack: process.env.NODE_ENV !== 'production' && err ? err.stack : undefined,
  });

  return res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', 'An unexpected error occurred'));
}

function notFoundHandler(_req, res) {
  res.status(404).json(formatErrorResponse('NOT_FOUND', 'Route not found'));
}

module.exports = { errorHandler, notFoundHandler, formatErrorResponse };
