import { describe, expect, it } from 'vitest';
import { AppController } from './app.controller';

describe('AppController', () => {
  it('returns service metadata', () => {
    const controller = new AppController();
    expect(controller.getInfo()).toEqual({
      service: 'feltlist-agent',
      status: 'ok',
    });
  });
});
