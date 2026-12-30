import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShutdownService, DomainException, ERROR_CODES } from '@/common';
import { AppConfigService, parseEnv } from '@/config';
import { HealthController } from './health.controller';

function createShutdownService(): AppShutdownService {
  const config = new AppConfigService(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '500' }));
  return new AppShutdownService(config);
}

describe('HealthController', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns ok status, semver version and non-negative integer uptimeSec', () => {
    const controller = new HealthController();
    const result = controller.getHealth();

    expect(result.status).toBe('ok');
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Number.isInteger(result.uptimeSec)).toBe(true);
    expect(result.uptimeSec).toBeGreaterThanOrEqual(0);
  });

  it('CA-2: keeps GET /health returning ok status during normal operation and shutdown without external probes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
    const shutdown = createShutdownService();
    const controller = new HealthController(shutdown);

    const beforeShutdown = controller.getHealth();
    expect(beforeShutdown.status).toBe('ok');
    expect(beforeShutdown.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Number.isInteger(beforeShutdown.uptimeSec)).toBe(true);
    expect(beforeShutdown.uptimeSec).toBeGreaterThanOrEqual(0);

    await shutdown.beginShutdown('SIGTERM');

    const duringShutdown = controller.getHealth();
    expect(duringShutdown.status).toBe('ok');
    expect(duringShutdown.version).toBe(beforeShutdown.version);
    expect(Number.isInteger(duringShutdown.uptimeSec)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CA-2: returns ready status, semver version and non-negative integer uptimeSec from getReadiness when ready', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
    const shutdown = createShutdownService();
    const controller = new HealthController(shutdown);

    const result = controller.getReadiness();

    expect(result.status).toBe('ready');
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Number.isInteger(result.uptimeSec)).toBe(true);
    expect(result.uptimeSec).toBeGreaterThanOrEqual(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('CA-2: returns ready status from getReadiness when instantiated without AppShutdownService', () => {
    const controller = new HealthController();

    const result = controller.getReadiness();

    expect(result.status).toBe('ready');
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Number.isInteger(result.uptimeSec)).toBe(true);
  });

  it('CA-2: throws 503 SERVICE_UNAVAILABLE DomainException from getReadiness once shutdown starts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network'));
    const shutdown = createShutdownService();
    const controller = new HealthController(shutdown);

    await shutdown.beginShutdown('SIGTERM');

    let caught: unknown;
    try {
      controller.getReadiness();
    } catch (error: unknown) {
      caught = error;
    }

    expect(ERROR_CODES).toContain('SERVICE_UNAVAILABLE');
    expect(caught).toBeInstanceOf(DomainException);
    const domainError = caught as DomainException;
    expect(domainError.code).toBe('SERVICE_UNAVAILABLE');
    expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
