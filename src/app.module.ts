import { type MiddlewareConsumer, Module, type NestModule, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Request } from 'express';
import { AgentModule } from './agent';
import { AppController } from './app.controller';
import { CatalogModule } from './catalog';
import { HttpExceptionFilter, ObservabilityModule, RequestIdMiddleware } from './common';
import { AppConfigModule, AppConfigService } from './config';
import { HealthModule } from './health';
import { PlaylistsModule } from './playlists';

@Module({
  imports: [
    AppConfigModule,
    ObservabilityModule,
    ThrottlerModule.forRootAsync({
      inject: [AppConfigService],
      useFactory: (config: AppConfigService) => ({
        skipIf: (context) => context.switchToHttp().getRequest<Request>().method === 'OPTIONS',
        throttlers: [
          {
            name: 'default',
            ttl: config.rateLimitTtlMs,
            limit: config.rateLimitMax,
          },
        ],
      }),
    }),
    HealthModule,
    CatalogModule,
    AgentModule,
    PlaylistsModule,
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_PIPE,
      useValue: new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    },
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
