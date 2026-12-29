import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { AppConfigService } from '@/config';

export const SHUTDOWN_DRAIN_SETTLE_MS = 50;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 15000;

@Injectable()
export class AppShutdownService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(AppShutdownService.name);
  private readonly abortController = new AbortController();
  private readonly idleWaiters = new Set<() => void>();
  private shuttingDown = false;
  private activeCount = 0;
  private drainPromise: Promise<void> | null = null;

  constructor(@Optional() @Inject(AppConfigService) private readonly config?: AppConfigService) {}

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  get isReady(): boolean {
    return !this.shuttingDown;
  }

  get inFlight(): number {
    return this.activeCount;
  }

  get drainTimeoutMs(): number {
    return this.config?.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  }

  get abortSignal(): AbortSignal {
    return this.abortController.signal;
  }

  beginOperation(): (() => void) | null {
    if (this.shuttingDown) {
      return null;
    }

    this.activeCount += 1;
    let released = false;

    return () => {
      if (released) {
        return;
      }
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.activeCount === 0) {
        this.notifyIdle();
      }
    };
  }

  beginShutdown(signal?: string): Promise<void> {
    this.shuttingDown = true;
    this.drainPromise ??= this.runDrain(signal);
    return this.drainPromise;
  }

  beforeApplicationShutdown(signal?: string): Promise<void> {
    return this.beginShutdown(signal);
  }

  private async runDrain(signal?: string): Promise<void> {
    if (this.activeCount === 0) {
      this.logger.log(
        JSON.stringify({
          event: 'shutdown_drain_completed',
          outcome: 'idle',
          ...(signal ? { signal } : {}),
        }),
      );
      return;
    }

    const drained = await this.waitUntilIdle(this.drainTimeoutMs);
    if (drained) {
      this.logger.log(
        JSON.stringify({
          event: 'shutdown_drain_completed',
          outcome: 'drained',
          ...(signal ? { signal } : {}),
        }),
      );
      return;
    }

    const remainingInFlight = this.activeCount;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(new DOMException('Application shutting down', 'AbortError'));
    }

    this.logger.warn(
      JSON.stringify({
        event: 'shutdown_drain_timeout',
        remainingInFlight,
        timeoutMs: this.drainTimeoutMs,
        ...(signal ? { signal } : {}),
      }),
    );

    if (this.activeCount > 0) {
      await this.waitUntilIdle(SHUTDOWN_DRAIN_SETTLE_MS);
    }
  }

  private waitUntilIdle(timeoutMs: number): Promise<boolean> {
    if (this.activeCount === 0) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const onIdle = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        resolve(true);
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.idleWaiters.delete(onIdle);
        resolve(this.activeCount === 0);
      }, timeoutMs);

      this.idleWaiters.add(onIdle);
    });
  }

  private notifyIdle(): void {
    const waiters = [...this.idleWaiters];
    this.idleWaiters.clear();
    for (const notify of waiters) {
      notify();
    }
  }
}
