import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CollaborationFailure,
  CollaborationReasonCode,
  OrchestratorMcpFailure,
  classifyApprovalFailure,
  providerFailureReasonCode,
} from "./index.ts";

describe("collaboration failures", () => {
  it("preserves legacy errors and structured recovery data over the tagged MCP wire", () => {
    const decode = Schema.decodeUnknownSync(OrchestratorMcpFailure);
    const encode = Schema.encodeSync(OrchestratorMcpFailure);
    const legacy = { code: "provider_unavailable", message: "Service unavailable" } as const;
    const payload = { _tag: "OrchestratorMcpFailure", ...legacy };
    expect(encode(new OrchestratorMcpFailure(legacy))).toEqual(payload);
    expect(encode(decode(payload))).toEqual(payload);
    const details = {
      reasonCode: "QUOTA_EXHAUSTED",
      stage: "execution",
      commitState: "accepted",
      retryable: true,
      resetAt: "2026-12-30T00:00:00.000Z",
      retryAfterMs: 600,
      requestedMode: "auto",
      effectiveCeiling: "auto",
      partialResultAvailable: true,
      nextActions: ["read_partial_result"],
    } as const;
    expect(encode(decode({ ...payload, ...details }))).toEqual({ ...payload, ...details });
    const accepts = Schema.is(CollaborationFailure);
    for (const reasonCode of CollaborationReasonCode.literals) {
      expect(accepts({ ...details, reasonCode })).toBe(true);
    }
    expect(accepts({ ...details, reasonCode: "MISSING_CODE" })).toBe(false);
    expect(accepts({ ...details, commitState: "submitted" })).toBe(false);
    expect(accepts({ ...details, retryAfterMs: -1 })).toBe(false);
    expect(accepts(legacy)).toBe(false);
  });

  it("reserves rejection for the user's explicit decline, independently of callback failures", () => {
    expect(classifyApprovalFailure({ outcome: "declined", actor: "user" })).toBe(
      "APPROVAL_REJECTED",
    );
    for (const actor of ["system", "agent", "unknown"] as const) {
      expect(classifyApprovalFailure({ outcome: "declined", actor })).toBe("APPROVAL_UNAVAILABLE");
    }
    for (const [outcome, reason] of [
      ["required", "APPROVAL_REQUIRED"],
      ["cancelled", "APPROVAL_CANCELLED"],
      ["expired", "APPROVAL_EXPIRED"],
      ["unavailable", "APPROVAL_UNAVAILABLE"],
      ["callback_failed", "APPROVAL_CALLBACK_FAILED"],
      ["delivery_unconfirmed", "APPROVAL_DELIVERY_UNCONFIRMED"],
      ["elicitation_unsupported", "ELICITATION_UNSUPPORTED"],
    ] as const) {
      expect(classifyApprovalFailure({ outcome })).toBe(reason);
    }
    expect(
      providerFailureReasonCode({
        class: "permission_error",
        message: "Request declined",
        code: "APPROVAL_REJECTED",
        retryable: null,
      }),
    ).not.toBe("APPROVAL_REJECTED");
  });
});
