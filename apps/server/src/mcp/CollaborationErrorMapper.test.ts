import { expect, it } from "@effect/vitest";
import {
  CollaborationReasonCode,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  collaborationError,
  failure,
  providerReason,
  providerUnavailable,
} from "./CollaborationErrorMapper.ts";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("fixture"),
  driver: ProviderDriverKind.make("codex"),
  installed: true,
  enabled: true,
  status: "error",
  version: "test",
  checkedAt: "2026-01-01T00:00:00.000Z",
  auth: { status: "authenticated" },
  models: [],
  slashCommands: [],
  skills: [],
};

it("translates known provider states before generic unavailability and preserves retry metadata", () => {
  const resetAt = "2026-03-02T02:00:00.000Z";
  expect(providerReason(undefined)).toBe("PROVIDER_NOT_CONFIGURED");
  expect(providerReason({ ...provider, enabled: false, installed: false })).toBe(
    "PROVIDER_DISABLED",
  );
  expect(providerReason({ ...provider, installed: false })).toBe("PROVIDER_NOT_INSTALLED");
  expect(providerReason({ ...provider, auth: { status: "unauthenticated" } })).toBe(
    "AUTH_UNAUTHENTICATED",
  );
  expect(providerReason(provider)).toBe("PROVIDER_UNAVAILABLE");
  expect(providerReason({ ...provider, message: "Account suspended" })).toBe("ACCOUNT_ERROR");
  expect(providerReason({ ...provider, message: "Host busy" })).toBe("HOST_BUSY");
  expect(
    providerUnavailable(
      {
        ...provider,
        message: "Quota exhausted",
        usageLimits: {
          checkedAt: provider.checkedAt,
          windows: [
            { id: "limit", kind: "weekly", label: "Weekly", usedPercent: 100, resetsAt: resetAt },
          ],
        },
      },
      "Limit",
    ),
  ).toMatchObject({ reasonCode: "QUOTA_EXHAUSTED", resetAt, retryable: true });
  expect(
    collaborationError({
      cause: {
        class: "usage_limit",
        code: "USAGE_LIMIT_REACHED",
        retryable: true,
        resetAt,
        message: "quota",
      },
    }),
  ).toMatchObject({ reasonCode: "QUOTA_EXHAUSTED", resetAt, commitState: "accepted" });
  expect(
    collaborationError({
      class: "provider_error",
      code: "429",
      message: "Limit",
      retryable: true,
      retryAfterMs: 1500,
    }),
  ).toMatchObject({ reasonCode: "RATE_LIMITED", retryAfterMs: 1500 });
  expect(
    collaborationError({
      class: "transport_error",
      code: null,
      message: "Offline",
      retryable: true,
    }).reasonCode,
  ).toBe("TARGET_UNREACHABLE");
  expect(
    failure("orchestration_error", "Unknown receipt", "DELIVERY_UNCONFIRMED").commitState,
  ).toBe("unknown");
  expect(
    failure("orchestration_error", "No stable source run was found for fork source latest_stable.")
      .reasonCode,
  ).toBe("FORK_SOURCE_NOT_READY");
});

it("retains the collaboration reason and original MCP code and message across an adapter boundary", () => {
  for (const reasonCode of CollaborationReasonCode.literals) {
    const mapped = collaborationError({
      cause: { code: "invalid_request", reasonCode, message: "Refused", retryAfterMs: 23 },
    });
    expect(collaborationError({ cause: { ...mapped, message: mapped.message } })).toMatchObject({
      code: "invalid_request",
      reasonCode,
      message: "Refused",
      stage: "mcp",
      retryAfterMs: 23,
    });
    expect(mapped).toMatchObject({
      code: "invalid_request",
      message: "Refused",
      reasonCode,
      retryAfterMs: 23,
    });
  }
  expect(
    collaborationError({
      class: "provider_error",
      code: "APPROVAL_REJECTED",
      message: "Automatic failure",
      retryable: false,
    }).reasonCode,
  ).not.toBe("APPROVAL_REJECTED");
  expect(collaborationError({ cause: { message: "internal storage path" } }).message).not.toContain(
    "internal storage path",
  );
});
