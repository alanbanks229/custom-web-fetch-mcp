export interface RateLimitResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: number;
  readonly retryAfterSeconds?: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  public constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number
  ) {}

  public check(key: string, now = Date.now()): RateLimitResult {
    if (this.maxRequests <= 0 || this.windowMs <= 0) {
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: this.maxRequests,
        resetAt: now + this.windowMs
      };
    }

    this.prune(now);

    const current = this.buckets.get(key);
    if (!current || current.resetAt <= now) {
      const resetAt = now + this.windowMs;
      this.buckets.set(key, { count: 1, resetAt });
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(this.maxRequests - 1, 0),
        resetAt
      };
    }

    current.count += 1;
    const remaining = Math.max(this.maxRequests - current.count, 0);
    if (current.count > this.maxRequests) {
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAt: current.resetAt,
        retryAfterSeconds: Math.max(Math.ceil((current.resetAt - now) / 1000), 1)
      };
    }

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining,
      resetAt: current.resetAt
    };
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAt <= now) {
        this.buckets.delete(key);
      }
    }
  }
}
