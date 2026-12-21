import { Global, Module } from '@nestjs/common';
import { APP_ENV_TOKEN, AppConfigService } from './app-config.service';
import { parseEnv } from './env.schema';

@Global()
@Module({
  providers: [
    {
      provide: APP_ENV_TOKEN,
      useFactory: () => parseEnv(process.env),
    },
    AppConfigService,
  ],
  exports: [AppConfigService],
})
export class AppConfigModule {}
