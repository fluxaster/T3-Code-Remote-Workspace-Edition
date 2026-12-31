/**
 * Bounded per-client sliding-window limiter for public auth exchange endpoints.
 * Callers should pass monotonic milliseconds (e.g. from `Clock.currentTimeNanos`).
 */

export interface AuthRateLimitOptions {
  /** Maximum attempts allowed per key within `windowMs`. Default: 30. */
  readonly maxAttempts?: number;
  /** Sliding window duration in milliseconds. Default: 60_000 (1 minute). */
  readonly windowMs?: number;
  /** Maximum tracked client keys to bound memory under spoofed traffic. Default: 4096. */
  readonly maxBuckets?: number;
}

export type AuthRateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface AuthRateLimiter {
  readonly checkAndConsume: (clientKey: string, nowMs: number) => AuthRateLimitDecision;
  readonly size: () => number;
}

const DEFAULT_MAX_ATTEMPTS = 30;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 4_096;

export function makeAuthRateLimiter(options: AuthRateLimitOptions = {}): AuthRateLimiter {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const windowMs = Math.max(1_000, Math.floor(options.windowMs ?? DEFAULT_WINDOW_MS));
  const maxBuckets = Math.max(16, Math.floor(options.maxBuckets ?? DEFAULT_MAX_BUCKETS));

  // Insertion-ordered Map gives O(1) oldest-key eviction when bounding bucket count.
  const buckets = new Map<string, number[]>();

  const evictUntilWithinCapacity = () => {
    for (const oldestKey of buckets.keys()) {
      if (buckets.size < maxBuckets) break;
      buckets.delete(oldestKey);
    }
  };

  const checkAndConsume = (rawKey: string, nowMs: number): AuthRateLimitDecision => {
    const key = rawKey.trim() || "unknown";
    const cutoffMs = nowMs - windowMs;

    const existing = buckets.get(key);
    let active: number[];
    if (existing !== undefined) {
      // Drop expired timestamps and guard against non-monotonic clock jumps (ts > nowMs).
      active = existing.filter((ts) => ts > cutoffMs && ts <= nowMs);
      buckets.delete(key);
    } else {
      active = [];
    }

    if (active.length >= maxAttempts) {
      buckets.set(key, active);
      const oldestMs = active[0]!;
      const retryAfterMs = Math.min(windowMs, Math.max(1_000, oldestMs + windowMs - nowMs));
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1_000),
      };
    }

    if (buckets.size >= maxBuckets) {
      evictUntilWithinCapacity();
    }

    active.push(nowMs);
    buckets.set(key, active);
    return { allowed: true };
  };

  return {
    checkAndConsume,
    size: () => buckets.size,
  };
}
