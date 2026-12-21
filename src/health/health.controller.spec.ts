import { describe, expect, it } from 'vitest';
import { HealthController } from './health.controller';

describe('HealthController', () => {
  it('returns ok status, semver version and non-negative integer uptimeSec', () => {
    const controller = new HealthController();
    const result = controller.getHealth();

    expect(result.status).toBe('ok');
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(Number.isInteger(result.uptimeSec)).toBe(true);
    expect(result.uptimeSec).toBeGreaterThanOrEqual(0);
  });
});
