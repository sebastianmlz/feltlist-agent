import type { INestApplication } from '@nestjs/common';
import { createCorsOptions } from './common';
import type { AppConfigService } from './config';

export function configureApp(app: INestApplication, config: AppConfigService): void {
  if (config.trustProxyHops > 0) {
    const instance = app.getHttpAdapter().getInstance() as {
      set?: (key: string, value: number) => void;
    };
    if (typeof instance.set === 'function') {
      instance.set('trust proxy', config.trustProxyHops);
    }
  }

  app.enableCors(createCorsOptions(config.corsOrigins));
}
