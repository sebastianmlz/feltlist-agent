import { Inject, Injectable } from '@nestjs/common';
import { AppConfigService } from '@/config';

@Injectable()
export class GenerationLimiterService {
  private active = 0;

  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {}

  get inFlight(): number {
    return this.active;
  }

  get maxConcurrent(): number {
    return this.config.maxConcurrentGenerations;
  }

  tryAcquire(): (() => void) | null {
    if (this.active >= this.maxConcurrent) {
      return null;
    }

    this.active += 1;
    let released = false;

    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }
}
