'use strict';

class AppError extends Error {
  constructor({ statusCode = 500, code = 'INTERNAL_ERROR', message = 'Internal server error', details }) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    Error.captureStackTrace(this, this.constructor);
  }
}

const badRequest = (message, code = 'BAD_REQUEST', details) =>
  new AppError({ statusCode: 400, code, message, details });

const validationError = (message, details) =>
  new AppError({ statusCode: 400, code: 'VALIDATION_ERROR', message, details });

const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError({ statusCode: 401, code, message });

const forbidden = (message = 'Insufficient permissions', code = 'FORBIDDEN') =>
  new AppError({ statusCode: 403, code, message });

const notFound = (message = 'Resource not found', code = 'NOT_FOUND') =>
  new AppError({ statusCode: 404, code, message });

const conflict = (message = 'Resource conflict', code = 'CONFLICT', details) =>
  new AppError({ statusCode: 409, code, message, details });

const serviceUnavailable = (message = 'Service temporarily unavailable', code = 'SERVICE_UNAVAILABLE') =>
  new AppError({ statusCode: 503, code, message });

module.exports = {
  AppError,
  badRequest,
  validationError,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  serviceUnavailable,
};
