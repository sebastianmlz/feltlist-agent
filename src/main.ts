import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { AppConfigService } from './config';
import { setupSwagger } from './swagger';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  const config = app.get(AppConfigService);
  configureApp(app, config);
  app.enableShutdownHooks();

  if (!config.isProduction) {
    setupSwagger(app);
  }

  await app.listen(config.port);
}

void bootstrap();
