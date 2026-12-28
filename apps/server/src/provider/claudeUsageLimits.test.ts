import { describe, expect, it } from "vite-plus/test";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";

import { claudeRateLimitEventToUpdate, claudeUsageResponseToLimits } from "./claudeUsageLimits.ts";

const checkedAt = "2026-07-18T10:00:00.000Z";
const noNames = { overageIncluded: undefined } as const;

describe("claudeUsageResponseToLimits", () => {
  it("maps the session, weekly, and model-scoped weekly windows", () => {
    expect(
      claudeUsageResponseToLimits({
        checkedAt,
        response: {
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 54, resets_at: "2026-07-18T14:39:00Z" },
            seven_day: { utilization: 18.4, resets_at: "2026-07-24T08:59:00+00:00" },
            seven_day_opus: { utilization: 3, resets_at: null },
            ...({
              model_scoped: [
                { display_name: "Fable", utilization: 73, resets_at: "2026-07-24T08:59:00Z" },
                { display_name: "Ghost", utilization: null, resets_at: null },
              ],
            } as object),
            extra_usage: {
              is_enabled: false,
              monthly_limit: null,
              used_credits: null,
              utilization: null,
            },
          },
        },
      }),
    ).toEqual({
      names: { overageIncluded: "Fable" },
      limits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 54,
            windowDurationMins: 300,
            resetsAt: "2026-07-18T14:39:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 18.4,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Fable",
            usedPercent: 73,
            windowDurationMins: 10080,
            resetsAt: "2026-07-24T08:59:00.000Z",
          },
        ],
      },
    });
  });

  const enterpriseResponse = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: null,
      spend: {
        enabled: true,
        used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
        limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
        percent: 9,
      },
      extra_usage: {
        is_enabled: true,
        used_credits: 4_631,
        monthly_limit: 50_000,
        utilization: 9.261999999999999,
        currency: "USD",
        decimal_places: 2,
      },
    },
  };
  const monthlyWindow = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: expect.closeTo(9.262, 10),
  };

  it("maps the captured Enterprise budget precisely, preferring spend beside rolling windows", () => {
    expect(claudeUsageResponseToLimits({ checkedAt, response: enterpriseResponse }).limits).toEqual(
      {
        checkedAt,
        windows: [monthlyWindow],
      },
    );
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        five_hour: { utilization: 12, resets_at: null },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: 30_000,
          utilization: 60,
        },
      },
    };
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 12,
        windowDurationMins: 300,
      },
      monthlyWindow,
    ]);
  });
});

describe("claudeRateLimitEventToUpdate", () => {
  it("scales the 0–1 utilization and epoch-second reset onto the probe's window id", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.85,
          resetsAt: 1_784_000_000,
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 85,
          windowDurationMins: 10080,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
      ],
    });
  });

  it("extracts 5h and 7d windows from unifiedWindows even on allowed events without top-level utilization", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed",
          ...({
            unifiedWindows: {
              "5h": { utilization: 0.42, resetsAt: 1_784_000_000 },
              "7d": { utilization: 0.195, resets_at: "2026-07-24T08:59:00Z" },
            },
          } as object),
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 42,
          windowDurationMins: 300,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 19.5,
          windowDurationMins: 10080,
          resetsAt: "2026-07-24T08:59:00.000Z",
        },
      ],
    });
  });

  it("deduplicates matching windows when both unifiedWindows and top-level fields are present", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "five_hour",
          utilization: 0.78,
          resetsAt: 1_784_000_000,
          ...({
            unifiedWindows: {
              five_hour: { utilization: 0.71, resetsAt: 1_784_000_000 },
              seven_day: { utilization: 0.25, resetsAt: 1_784_500_000 },
            },
          } as object),
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 78,
          windowDurationMins: 300,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 25,
          windowDurationMins: 10080,
          resetsAt: "2026-07-19T22:26:40.000Z",
        },
      ],
    });
  });

  it("preserves unifiedWindows resetsAt when top-level rateLimitType omits resetsAt (P2-06)", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: "allowed_warning",
          rateLimitType: "five_hour",
          utilization: 0.38,
          ...({
            unifiedWindows: {
              five_hour: { utilization: 0.34, resetsAt: 1_784_000_000 },
            },
          } as object),
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 38,
          windowDurationMins: 300,
          resetsAt: "2026-07-14T03:33:20.000Z",
        },
      ],
    });
  });

  it("clears probeFailed when stream delivers both five_hour and seven_day while keeping extra windows (P1-03)", () => {
    const update = claudeRateLimitEventToUpdate(
      {
        status: "allowed",
        ...({
          unifiedWindows: {
            "5h": { utilization: 0.24, resetsAt: 1_784_000_000 },
            "7d": { utilization: 0.13, resetsAt: 1_784_500_000 },
          },
        } as object),
      },
      noNames,
    )!;
    const recovered = applyUsageLimitsUpdate({
      previous: {
        checkedAt: "2026-07-14T00:00:00.000Z",
        windows: [
          {
            id: "monthly_spend",
            kind: "monthly",
            label: "Monthly spend",
            usedPercent: 12,
          },
        ],
        unavailable: { reason: "probeFailed" },
      },
      update,
      checkedAt: "2026-07-14T01:00:00.000Z",
    });
    expect(recovered?.unavailable).toBeUndefined();
    expect(recovered?.windows.map((w) => w.id)).toEqual([
      "five_hour",
      "seven_day",
      "monthly_spend",
    ]);

    const delayed = applyUsageLimitsUpdate({ previous: recovered, update, checkedAt });
    expect(delayed?.windows.map((window) => window.id)).toEqual(["seven_day", "monthly_spend"]);
    expect(delayed?.unavailable?.reason).toBe("resetPending");

    const unsupported = applyUsageLimitsUpdate({
      previous: {
        checkedAt: "2026-07-14T00:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported" },
      },
      update,
      checkedAt,
    });
    expect(unsupported?.unavailable?.reason).toBe("unsupported");
    expect(unsupported?.windows).toEqual([]);
  });
});
