import { randomUUID } from 'node:crypto';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Inject,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { AppConfigService } from '@/config';
import { DomainException, type ErrorCode, type ErrorEnvelope } from './errors';
import { getRequestId } from './request-context';
import { REQUEST_ID_HEADER, type RequestWithId } from './request-id.middleware';
import { formatStructuredLog, stripQueryFromUrl } from './structured-log';

interface MappedError {
  status: number;
  code: ErrorCode;
  message: string;
  details?: unknown;
}

function mapHttpStatusToCode(status: number): ErrorCode {
  if (status === Number(HttpStatus.NOT_FOUND)) return 'NOT_FOUND';
  if (status === Number(HttpStatus.TOO_MANY_REQUESTS)) return 'RATE_LIMITED';
  if (status >= 400 && status < 500) return 'VALIDATION_ERROR';
  return 'INTERNAL_ERROR';
}

function mapException(exception: unknown): MappedError {
  if (exception instanceof DomainException) {
    return {
      status: exception.getStatus(),
      code: exception.code,
      message: exception.message,
      details: exception.details,
    };
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const body = exception.getResponse();
    const code = mapHttpStatusToCode(status);

    if (typeof body === 'string') {
      return { status, code, message: body };
    }

    if (body && typeof body === 'object') {
      const record = body as { message?: string | string[] };
      if (Array.isArray(record.message)) {
        return {
          status,
          code,
          message: 'Validation failed',
          details: record.message,
        };
      }
      if (typeof record.message === 'string') {
        return { status, code, message: record.message };
      }
    }

    return { status, code, message: exception.message };
  }

  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  };
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    if (res.destroyed || res.writableEnded || res.headersSent) return;

    const req = ctx.getRequest<RequestWithId>();
    const requestId = req.requestId ?? getRequestId() ?? randomUUID();
    res.setHeader(REQUEST_ID_HEADER, requestId);

    if (
      exception instanceof DomainException &&
      typeof exception.retryAfterSec === 'number' &&
      Number.isFinite(exception.retryAfterSec) &&
      exception.retryAfterSec >= 1
    ) {
      res.setHeader('Retry-After', String(Math.trunc(exception.retryAfterSec)));
    }

    const mapped = mapException(exception);

    if (mapped.status >= 500) {
      this.logger.error(
        formatStructuredLog({
          event: 'http_error',
          requestId,
          stage: 'http',
          code: mapped.code,
          status: mapped.status,
          method: req.method,
          path: stripQueryFromUrl(req.originalUrl, req.path),
          errorName: exception instanceof Error ? exception.name : 'UnknownError',
          // Messages and stack traces must never reach production logs (issues #5, #115).
          ...(this.config.isProduction
            ? {}
            : {
                error: exception instanceof Error ? exception.message : 'Unknown error',
                stack: exception instanceof Error ? exception.stack : undefined,
              }),
        }),
      );
    }

    const payload: ErrorEnvelope = {
      error: {
        code: mapped.code,
        message: mapped.message,
        requestId,
        ...(mapped.details !== undefined ? { details: mapped.details } : {}),
      },
    };

    res.status(mapped.status).json(payload);
  }
}
