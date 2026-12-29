import { describe, expect, it } from "@effect/vitest";

import {
  compareInteractionModes,
  compareRuntimeModes,
  evaluatePermissionMonotonicity,
  intersectRuntimeModes,
  isRuntimeModeAbove,
  isRuntimeModeEscalation,
  resolveInheritedRuntimeMode,
} from "./providerPolicy.ts";

const modes = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
const interactions = ["plan", "default"] as const;
const permissions = modes.flatMap((runtimeMode, rank) =>
  interactions.map((interactionMode) => ({ runtimeMode, interactionMode, rank })),
);

describe("permission monotonicity", () => {
  it.each(permissions.flatMap((caller) => permissions.map((target) => [caller, target] as const)))(
    "checks %j against %j on both axes",
    (caller, target) => {
      const runtime = Math.sign(target.rank - caller.rank);
      const interaction =
        Number(target.interactionMode === "default") - Number(caller.interactionMode === "default");
      expect(compareRuntimeModes(target.runtimeMode, caller.runtimeMode)).toBe(runtime);
      expect(isRuntimeModeEscalation(target.runtimeMode, caller.runtimeMode)).toBe(runtime > 0);
      expect(isRuntimeModeAbove(target.runtimeMode, caller.runtimeMode)).toBe(runtime > 0);
      expect(compareInteractionModes(target.interactionMode, caller.interactionMode)).toBe(
        interaction,
      );
      expect(intersectRuntimeModes(caller.runtimeMode, target.runtimeMode)).toBe(
        modes[Math.min(caller.rank, target.rank)],
      );
      const result = evaluatePermissionMonotonicity(caller, target);
      if (runtime > 0 || interaction > 0) {
        expect(result).toMatchObject({
          ok: false,
          commitState: "not_submitted",
          reasonCode: runtime > 0 ? "PERMISSION_ESCALATION_BLOCKED" : "INTERACTION_MODE_BLOCKED",
          requestedMode: runtime > 0 ? target.runtimeMode : target.interactionMode,
          effectiveCeiling: runtime > 0 ? caller.runtimeMode : caller.interactionMode,
        });
      } else {
        expect(result.ok).toBe(true);
      }
    },
  );

  it("intersects all four ceilings, regardless of which party is most restrictive", () => {
    expect(isRuntimeModeAbove("full-access", undefined)).toBe(false);
    for (const caller of modes) {
      for (const task of [...modes, undefined]) {
        for (const peer of [...modes, undefined]) {
          for (const organization of [...modes, undefined]) {
            const limits = [caller, task, peer, organization] as const;
            const expected = modes.find((mode) => limits.includes(mode));
            expect(intersectRuntimeModes(limits)).toBe(expected);
            expect(
              resolveInheritedRuntimeMode({
                callerMode: caller,
                taskCeiling: task,
                peerCeiling: peer,
                organizationCeiling: organization,
              }),
            ).toEqual({ ok: true, runtimeMode: expected, effectiveCeiling: expected });
          }
        }
      }
    }
  });

  it("selects the highest supported inherited mode and keeps explicit choices exact", () => {
    const limits = {
      callerMode: "full-access",
      peerCeiling: "auto",
      supportedRuntimeModes: ["auto-accept-edits", "full-access", "approval-required"],
    } as const;
    for (const requestedMode of [undefined, "inherit"] as const) {
      expect(resolveInheritedRuntimeMode({ ...limits, requestedMode })).toEqual({
        ok: true,
        runtimeMode: "auto-accept-edits",
        effectiveCeiling: "auto",
      });
    }
    expect(
      resolveInheritedRuntimeMode({ ...limits, requestedMode: "approval-required" }),
    ).toMatchObject({
      ok: true,
      runtimeMode: "approval-required",
    });
    expect(resolveInheritedRuntimeMode({ ...limits, requestedMode: "auto" })).toMatchObject({
      ok: false,
      reasonCode: "RUNTIME_MODE_UNSUPPORTED",
      requestedMode: "auto",
    });
    expect(resolveInheritedRuntimeMode({ ...limits, requestedMode: "full-access" })).toMatchObject({
      ok: false,
      reasonCode: "PERMISSION_ESCALATION_BLOCKED",
      effectiveCeiling: "auto",
    });
  });

  it("refuses inheritance when the provider has no compliant mode", () => {
    for (const supportedRuntimeModes of [[], ["full-access"]] as const) {
      expect(
        resolveInheritedRuntimeMode({ callerMode: "auto", supportedRuntimeModes }),
      ).toMatchObject({
        ok: false,
        reasonCode: "RUNTIME_MODE_UNSUPPORTED",
        supportedRuntimeModes,
      });
    }
  });
});
