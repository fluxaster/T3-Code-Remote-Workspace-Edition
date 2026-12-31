import { describe, expect, it } from "vite-plus/test";

import { makeAuthRateLimiter } from "./authRateLimit.ts";

describe("authRateLimit", () => {
  it("allows up to maxAttempts within the window and rejects excess with Retry-After", () => {
    const limiter = makeAuthRateLimiter({ maxAttempts: 3, windowMs: 10_000 });

    expect(limiter.checkAndConsume("203.0.113.1", 1_000)).toEqual({ allowed: true });
    expect(limiter.checkAndConsume("203.0.113.1", 2_000)).toEqual({ allowed: true });
    expect(limiter.checkAndConsume("203.0.113.1", 3_000)).toEqual({ allowed: true });

    const blocked = limiter.checkAndConsume("203.0.113.1", 4_000);
    expect(blocked).toEqual({ allowed: false, retryAfterSeconds: 7 });

    // Distinct client key is unaffected.
    expect(limiter.checkAndConsume("203.0.113.2", 4_000)).toEqual({ allowed: true });

    // Once the oldest timestamp expires (> 1_000 + 10_000), requests succeed again.
    expect(limiter.checkAndConsume("203.0.113.1", 11_001)).toEqual({ allowed: true });
  });

  it("drops future timestamps on clock rollback instead of returning absurd Retry-After values", () => {
    const limiter = makeAuthRateLimiter({ maxAttempts: 2, windowMs: 60_000 });
    expect(limiter.checkAndConsume("203.0.113.1", 3_600_000)).toEqual({ allowed: true });
    expect(limiter.checkAndConsume("203.0.113.1", 3_600_100)).toEqual({ allowed: true });
    expect(limiter.checkAndConsume("203.0.113.1", 1_000)).toEqual({ allowed: true });
  });

  it("bounds total tracked buckets under high-cardinality traffic", () => {
    const limiter = makeAuthRateLimiter({ maxAttempts: 5, windowMs: 60_000, maxBuckets: 16 });
    for (let i = 0; i < 40; i += 1) {
      expect(limiter.checkAndConsume(`198.51.100.${i}`, 1_000 + i)).toEqual({ allowed: true });
    }
    expect(limiter.size()).toBeLessThanOrEqual(16);
  });
});
