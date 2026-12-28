import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("clears a failed refresh when unchanged stream windows have both been confirmed", () => {
    const failed = resolveUsageLimitsAfterProbe({
      published,
      probed: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    const first = applyUsageLimitsUpdate({
      previous: failed,
      checkedAt: "2026-09-03T12:00:01.000Z",
      update: { windows: [session] },
    });
    expect(first?.unavailable?.reason).toBe("probeFailed");
    const checkedAtAgain = "2026-09-03T12:00:02.000Z";
    const second = applyUsageLimitsUpdate({
      previous: first,
      checkedAt: checkedAtAgain,
      update: { windows: [weekly] },
    });
    expect(second).toEqual({ ...published, checkedAt: checkedAtAgain });
    expect(
      applyUsageLimitsUpdate({
        previous: failed,
        checkedAt: checkedAtAgain,
        update: published,
      }),
    ).toEqual(second);
    expect(resolveUsageLimitsAfterProbe({ published: failed, probed: published })).toEqual(
      published,
    );
  });

  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("retires only expired windows on an idle reset, including when the Host timestamps the original read", () => {
    const probed = { checkedAt, windows: [], unavailable: { reason: "resetPending" as const } };
    const now = Date.parse(session.resetsAt);
    const cleared = resolveUsageLimitsAfterProbe({
      published: { checkedAt, windows: [{ ...session, usedPercent: 100 }, weekly] },
      probed,
      now,
    });
    expect(cleared).toEqual({ ...probed, windows: [weekly] });
    const failed = resolveUsageLimitsAfterProbe({
      published: cleared,
      probed: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
      now,
    });
    expect(failed?.unavailable?.reason).toBe("probeFailed");
    expect(failed?.windows).toEqual([weekly]);
    const renewed = applyUsageLimitsUpdate({
      previous: cleared,
      checkedAt: "2026-09-03T14:01:00.000Z",
      update: { windows: [{ ...session, usedPercent: 4, resetsAt: "2026-09-03T19:00:00.000Z" }] },
    });
    expect(renewed?.unavailable).toBeUndefined();
    expect(renewed?.windows.map((item) => item.usedPercent)).toEqual([4, 20]);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    const retained = resolveUsageLimitsAfterProbe({ published, probed: failed });
    expect(retained?.windows).toBe(published.windows);
    expect(retained?.unavailable?.reason).toBe("probeFailed");
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
