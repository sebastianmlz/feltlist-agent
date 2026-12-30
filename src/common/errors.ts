import { HttpException, HttpStatus } from '@nestjs/common';

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'LLM_QUOTA_EXCEEDED',
  'LLM_UNAVAILABLE',
  'CATALOG_UNAVAILABLE',
  'CAPACITY_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INSUFFICIENT_TRACKS',
  'RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'NOT_FOUND',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

export class DomainException extends HttpException {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly retryAfterSec?: number;

  constructor(
    code: ErrorCode,
    message: string,
    status: HttpStatus = HttpStatus.INTERNAL_SERVER_ERROR,
    details?: unknown,
    retryAfterSec?: number,
  ) {
    super(message, status);
    this.code = code;
    this.details = details;
    this.retryAfterSec = retryAfterSec;
  }
}
