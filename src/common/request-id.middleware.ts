import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { runWithRequestContext } from './request-context';
import { formatStructuredLog, stripQueryFromUrl } from './structured-log';

export const REQUEST_ID_HEADER = 'x-request-id';

export interface RequestWithId extends Request {
  requestId?: string;
}

function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const trimmed = candidate?.trim();
  if (trimmed && trimmed.length <= 128 && /^[\w.:-]+$/.test(trimmed)) {
    return trimmed;
  }
  return randomUUID();
}

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: RequestWithId, res: Response, next: NextFunction): void {
    const startMs = Date.now();
    const requestId = resolveRequestId(req.headers[REQUEST_ID_HEADER]);
    req.requestId = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);

    res.on('finish', () => {
      const durationMs = Date.now() - startMs;
      this.logger.log(
        formatStructuredLog({
          event: 'http_request',
          requestId,
          stage: 'http',
          method: req.method,
          path: stripQueryFromUrl(req.originalUrl, req.path),
          status: res.statusCode,
          durationMs,
        }),
      );
    });

    runWithRequestContext({ requestId }, () => next());
  }
}
