import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '@/app.module';
import { REQUEST_ID_HEADER } from '@/common';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET / returns service metadata and generates x-request-id header', async () => {
    const response = await request(app.getHttpServer()).get('/').expect(200);
    expect(response.body).toEqual({
      service: 'feltlist-agent',
      status: 'ok',
    });
    expect(response.headers[REQUEST_ID_HEADER]).toBeTruthy();
  });

  it('propagates valid incoming x-request-id header and returns unified 404 envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/does-not-exist')
      .set(REQUEST_ID_HEADER, 'trace-abc-123')
      .expect(404);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-abc-123');
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Cannot GET /does-not-exist',
        requestId: 'trace-abc-123',
      },
    });
  });

  it('GET /health returns typed health payload', async () => {
    const response = await request(app.getHttpServer()).get('/health').expect(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      version: expect.stringMatching(/^\d+\.\d+\.\d+/) as unknown,
    });
    expect(typeof (response.body as { uptimeSec: unknown }).uptimeSec).toBe('number');
  });
});
