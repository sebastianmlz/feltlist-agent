import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppController } from './app.controller';
import { CatalogModule } from './catalog';
import { HttpExceptionFilter, RequestIdMiddleware } from './common';
import { AppConfigModule } from './config';
import { HealthModule } from './health';

@Module({
  imports: [AppConfigModule, HealthModule, CatalogModule],
  controllers: [AppController],
  providers: [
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
