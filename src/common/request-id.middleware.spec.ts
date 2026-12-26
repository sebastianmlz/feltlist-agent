import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import type { NextFunction, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRequestId } from './request-context';
import {
  REQUEST_ID_HEADER,
  RequestIdMiddleware,
  type RequestWithId,
} from './request-id.middleware';

interface MockReqResOptions {
  method?: string;
  originalUrl?: string;
  path?: string;
  statusCode?: number;
  headerRequestId?: string | string[];
}

function createMockReqRes(options: MockReqResOptions = {}) {
  const emitter = new EventEmitter();
  const setHeader = vi.fn();

  const req = {
    method: options.method ?? 'POST',
    originalUrl: options.originalUrl,
    path: options.path ?? '/playlists/generate',
    headers:
      options.headerRequestId !== undefined ? { [REQUEST_ID_HEADER]: options.headerRequestId } : {},
  } as unknown as RequestWithId;

  const res = {
    statusCode: options.statusCode ?? 200,
    setHeader,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return res;
    },
  } as unknown as Response;

  return {
    req,
    res,
    setHeader,
    emitFinish: () => emitter.emit('finish'),
  };
}

describe('RequestIdMiddleware', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('CA-1: logs structured http_request with clean path and without query string or fragment', () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const middleware = new RequestIdMiddleware();
    const { req, res, emitFinish } = createMockReqRes({
      method: 'POST',
      originalUrl: '/playlists/generate?token=QUERY_SECRET&mood=MARKER#frag',
      path: '/playlists/generate',
      statusCode: 200,
      headerRequestId: 'req-obs-1',
    });

    middleware.use(req, res, () => undefined);
    emitFinish();

    expect(logSpy).toHaveBeenCalledTimes(1);
    const rawLog = String(logSpy.mock.calls[0]?.[0]);
    const entry = JSON.parse(rawLog) as Record<string, unknown>;

    expect(entry).toMatchObject({
      event: 'http_request',
      requestId: 'req-obs-1',
      stage: 'http',
      method: 'POST',
      path: '/playlists/generate',
      status: 200,
    });
    expect(typeof entry.durationMs).toBe('number');
    expect(Number.isInteger(entry.durationMs)).toBe(true);
    expect(entry.durationMs as number).toBeGreaterThanOrEqual(0);
    expect(Object.keys(entry).sort()).toEqual([
      'durationMs',
      'event',
      'method',
      'path',
      'requestId',
      'stage',
      'status',
    ]);
    expect(rawLog).not.toContain('QUERY_SECRET');
    expect(rawLog).not.toContain('MARKER');
    expect(rawLog).not.toContain('#frag');
  });

  it('CA-1: falls back to sanitized req.path when originalUrl is missing or empty', () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const middleware = new RequestIdMiddleware();
    const { req, res, emitFinish } = createMockReqRes({
      method: 'GET',
      originalUrl: undefined,
      path: '/health?debug=LEAK_ME#top',
      statusCode: 200,
      headerRequestId: 'req-fallback-path',
    });

    middleware.use(req, res, () => undefined);
    emitFinish();

    const rawLog = String(logSpy.mock.calls[0]?.[0]);
    const entry = JSON.parse(rawLog) as Record<string, unknown>;
    expect(entry.path).toBe('/health');
    expect(rawLog).not.toContain('LEAK_ME');
    expect(rawLog).not.toContain('#top');
  });

  it('CA-2: propagates resolved requestId through AsyncLocalStorage during next() and async work', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const middleware = new RequestIdMiddleware();
    const { req, res, setHeader, emitFinish } = createMockReqRes({
      originalUrl: '/playlists/generate?foo=bar',
      headerRequestId: 'req-trace-42',
    });

    let syncContextId: string | undefined;
    let asyncContextId: string | undefined;
    let asyncTask: Promise<void> = Promise.resolve();

    const next: NextFunction = () => {
      syncContextId = getRequestId();
      asyncTask = Promise.resolve().then(() => {
        asyncContextId = getRequestId();
      });
    };

    middleware.use(req, res, next);
    await asyncTask;
    emitFinish();

    expect(req.requestId).toBe('req-trace-42');
    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'req-trace-42');
    expect(syncContextId).toBe('req-trace-42');
    expect(asyncContextId).toBe('req-trace-42');
    expect(getRequestId()).toBeUndefined();
  });

  it('CA-2: generates a UUID requestId when header is invalid and correlates context and finish log', () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const middleware = new RequestIdMiddleware();
    const { req, res, setHeader, emitFinish } = createMockReqRes({
      originalUrl: '/playlists/generate',
      headerRequestId: 'invalid request id with spaces!',
    });

    let contextId: string | undefined;
    middleware.use(req, res, () => {
      contextId = getRequestId();
    });
    emitFinish();

    expect(req.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, req.requestId);
    expect(contextId).toBe(req.requestId);

    const entry = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(entry.requestId).toBe(req.requestId);
  });

  it('CA-1: records elapsed durationMs as a non-negative integer when finish fires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const middleware = new RequestIdMiddleware();
    const { req, res, emitFinish } = createMockReqRes({
      originalUrl: '/playlists/generate',
      headerRequestId: 'req-duration',
    });

    middleware.use(req, res, () => undefined);
    vi.advanceTimersByTime(42);
    emitFinish();

    const entry = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(entry.durationMs).toBe(42);
  });
});
