import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppConfigService } from '@/config';

export const GEMINI_BUDGET_NOW_TOKEN = Symbol('GEMINI_BUDGET_NOW_TOKEN');

export type GeminiBudgetCheckResult =
  | { readonly available: true }
  | { readonly available: false; readonly retryAfterSec: number };

export type GeminiBudgetConsumeResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSec: number };

export interface GeminiBudgetConsumer {
  checkAvailability(): GeminiBudgetCheckResult;
  tryConsume(): GeminiBudgetConsumeResult;
}

@Injectable()
export class GeminiBudgetService implements GeminiBudgetConsumer {
  private readonly timestamps: number[] = [];
  private readonly nowFn: () => number;

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional() @Inject(GEMINI_BUDGET_NOW_TOKEN) nowFn?: () => number,
  ) {
    this.nowFn = nowFn ?? Date.now;
  }

  get windowMs(): number {
    return this.config.geminiBudgetWindowMs;
  }

  get maxCalls(): number {
    return this.config.geminiBudgetMaxCalls;
  }

  checkAvailability(): GeminiBudgetCheckResult {
    const now = this.nowFn();
    this.prune(now);
    if (this.timestamps.length < this.maxCalls) {
      return { available: true };
    }
    return { available: false, retryAfterSec: this.computeRetryAfterSec(now) };
  }

  tryConsume(): GeminiBudgetConsumeResult {
    const now = this.nowFn();
    this.prune(now);
    if (this.timestamps.length >= this.maxCalls) {
      return { allowed: false, retryAfterSec: this.computeRetryAfterSec(now) };
    }
    this.timestamps.push(now);
    return { allowed: true };
  }

  reset(): void {
    this.timestamps.length = 0;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0) {
      const oldest = this.timestamps[0];
      if (oldest === undefined || oldest > cutoff) break;
      this.timestamps.shift();
    }
  }

  private computeRetryAfterSec(now: number): number {
    const oldest = this.timestamps[0];
    if (oldest === undefined) return 1;
    return Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1_000));
  }
}
