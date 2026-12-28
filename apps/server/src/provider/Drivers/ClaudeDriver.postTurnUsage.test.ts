import { describe, expect, it } from "vite-plus/test";
import { isUserInteractiveTurnForUsageRefresh } from "../../remote/remoteExecutionPolicy.ts";

describe("remote usage turn origin", () => {
  const origin = {
    createdBy: "user",
    creationSource: "web",
    scheduled: false,
    subagent: false,
  } as const;

  it("accepts user messages from both clients and excludes unattended work", () => {
    expect(isUserInteractiveTurnForUsageRefresh({ origin })).toBe(true);
    expect(
      isUserInteractiveTurnForUsageRefresh({
        origin: { ...origin, creationSource: "mobile" },
      }),
    ).toBe(true);
    expect(isUserInteractiveTurnForUsageRefresh(undefined)).toBe(false);
    expect(isUserInteractiveTurnForUsageRefresh({})).toBe(false);
    expect(isUserInteractiveTurnForUsageRefresh({ origin, restartContinuation: true })).toBe(false);
    for (const overrides of [
      { scheduled: true },
      { subagent: true },
      { createdBy: "agent" },
      { createdBy: "system" },
      { creationSource: "server" },
    ] as const) {
      expect(isUserInteractiveTurnForUsageRefresh({ origin: { ...origin, ...overrides } })).toBe(
        false,
      );
    }
  });
});
