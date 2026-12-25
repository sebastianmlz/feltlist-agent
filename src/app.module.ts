import { type MiddlewareConsumer, Module, type NestModule, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_PIPE } from '@nestjs/core';
import { AgentModule } from './agent';
import { AppController } from './app.controller';
import { CatalogModule } from './catalog';
import { HttpExceptionFilter, RequestIdMiddleware } from './common';
import { AppConfigModule } from './config';
import { HealthModule } from './health';
import { PlaylistsModule } from './playlists';

@Module({
  imports: [AppConfigModule, HealthModule, CatalogModule, AgentModule, PlaylistsModule],
  controllers: [AppController],
  providers: [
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
