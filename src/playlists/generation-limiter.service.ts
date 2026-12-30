import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppShutdownService } from '@/common';
import { AppConfigService } from '@/config';

@Injectable()
export class GenerationLimiterService {
  private active = 0;

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional() @Inject(AppShutdownService) private readonly shutdown?: AppShutdownService,
  ) {}

  get inFlight(): number {
    return this.active;
  }

  get maxConcurrent(): number {
    return this.config.maxConcurrentGenerations;
  }

  tryAcquire(): (() => void) | null {
    if (this.shutdown?.isShuttingDown || this.active >= this.maxConcurrent) {
      return null;
    }

    const releaseShutdown = this.shutdown?.beginOperation();
    if (this.shutdown && !releaseShutdown) {
      return null;
    }

    this.active += 1;
    let released = false;

    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      releaseShutdown?.();
    };
  }
}
