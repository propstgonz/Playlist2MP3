import { HttpError } from "./http.js";

const PRUNE_ABOVE = 1000;

export interface AttemptLimit {
  readonly key: string;
  readonly burst: number;
  readonly intervalMs: number;
}

export class AttemptLimiter {
  private readonly busyUntil = new Map<string, number>();

  take(limits: readonly AttemptLimit[]): void {
    const now = Date.now();
    const waitMs = Math.max(
      ...limits.map((limit) => this.current(limit, now) - now - (limit.burst - 1) * limit.intervalMs),
    );
    if (waitMs > 0) {
      const retryAfterSec = Math.ceil(waitMs / 1000);
      throw new HttpError(429, "too-many-attempts", `Too many attempts. Try again in ${retryAfterSec} seconds.`, {
        retryAfterSec,
      });
    }
    if (this.busyUntil.size > PRUNE_ABOVE) {
      for (const [key, until] of this.busyUntil) {
        if (until <= now) {
          this.busyUntil.delete(key);
        }
      }
    }
    for (const limit of limits) {
      this.busyUntil.set(limit.key, this.current(limit, now) + limit.intervalMs);
    }
  }

  refund(limits: readonly AttemptLimit[]): void {
    const now = Date.now();
    for (const limit of limits) {
      this.busyUntil.set(limit.key, this.current(limit, now) - limit.intervalMs);
    }
  }

  private current(limit: AttemptLimit, now: number): number {
    const until = this.busyUntil.get(limit.key) ?? now;
    return Math.min(Math.max(until, now), now + limit.burst * limit.intervalMs);
  }
}
