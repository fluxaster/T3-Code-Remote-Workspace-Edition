import { performRecovery } from "@t3tools/client-runtime/state/recovery-attempt";
import { classifyRecoveryFailure } from "@t3tools/shared/threadRecovery";
import { CommandId, MessageId, OrchestrationV2DispatchCommandError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";

describe("getThreadErrorBannerMessage", () => {
  it("extracts a readable nested message without trimming its whitespace", () => {
    const message =
      "  This model is not supported with a ChatGPT account.\nChoose another model.  ";
    const error = ` \n${JSON.stringify({ error: { message, code: "unsupported_model" } })}\t `;

    expect(getThreadErrorBannerMessage(error)).toBe(message);
  });
});

describe("ThreadErrorBanner", () => {
  it("reappears when a later run fails with the same error on the same thread", () => {
    const error = "Turn failed";
    const dismissedKey = getThreadErrorBannerKey("env:thread-c", error, "run-a");
    dismissThreadErrorBannerForSession(dismissedKey);
    const laterRunKey = getThreadErrorBannerKey("env:thread-c", error, "run-b");

    expect(isThreadErrorBannerDismissedForSession(dismissedKey)).toBe(true);
    expect(isThreadErrorBannerDismissedForSession(laterRunKey)).toBe(false);
    expect(
      shouldShowThreadErrorBanner(
        "env:thread-c",
        error,
        isThreadErrorBannerDismissedForSession(laterRunKey),
      ),
    ).toBe(true);
  });
});

it.each([
  ["Provider session failed to open", "startup"],
  ["Failed to start Claude Code", "startup"],
  ["Provider event stream ended without a root terminal.", "connection"],
  ["ProviderAdapterEventStreamError", "connection"],
  ["Authentication required", "setup"],
  ["HTTP 403: permission denied", "setup"],
  ["Usage limit", "other"],
  ["Generic failure", "other"],
])("classifies %s without relying on the provider driver", (message, expected) => {
  expect(classifyRecoveryFailure({ class: "unknown", message, code: null, retryable: null })).toBe(
    expected,
  );
});

it("shares the send lock and keeps both ids when the socket drops before the receipt", async () => {
  const storage = new Map<string, string>();
  const pending = Promise.withResolvers<void>();
  const ids: string[] = [];
  let allocations = 0;
  const input = {
    routeThreadKey: "test:A",
    sourceKey: "failed-run",
    action: "retry" as const,
    sendInFlight: { current: false },
    storage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    allocate: () => ({
      commandId: CommandId.make(`command:${++allocations}`),
      messageId: MessageId.make(`message:${allocations}`),
    }),
  };
  const attempts = Array.from({ length: 10 }, () =>
    performRecovery({
      ...input,
      dispatch: async (pair) => {
        ids.push(JSON.stringify(pair));
        await pending.promise;
        return AsyncResult.failure(Cause.interrupt(1));
      },
    }),
  );
  expect(ids).toHaveLength(1);
  pending.resolve();
  const results = await Promise.all(attempts);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(results[0]?.confirmed).toBe(false);
  expect(storage.size).toBe(1);
  const again = await performRecovery({
    ...input,
    dispatch: async (pair) => {
      ids.push(JSON.stringify(pair));
      return AsyncResult.success({ delivery: "started" });
    },
  });
  expect(again?.confirmed).toBe(true);
  expect(ids[0]).toBe(ids[1]);
  expect(allocations).toBe(1);
  expect(storage.size).toBe(0);
  expect(input.sendInFlight.current).toBe(false);
});

it("only retires uncertain recovery ids on a definitive response for that command", async () => {
  const storage = new Map<string, string>();
  const input = {
    routeThreadKey: "one",
    sourceKey: "failure",
    action: "continue" as const,
    sendInFlight: { current: false },
    storage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    allocate: () => ({ commandId: CommandId.make("first"), messageId: MessageId.make("first") }),
  };
  await performRecovery({
    ...input,
    dispatch: async () => AsyncResult.failure(Cause.interrupt(1)),
  });
  for (const id of ["different", "first"]) {
    const outcome = await performRecovery({
      ...input,
      dispatch: async () =>
        AsyncResult.failure(
          Cause.fail(
            new OrchestrationV2DispatchCommandError({
              commandId: CommandId.make(id),
              commandType: "message.dispatch",
              message: "rejected",
              cause: new Error("rejected"),
            }),
          ),
        ),
    });
    expect(outcome?.confirmed).toBe(id === "first");
    expect(storage.size).toBe(id === "first" ? 0 : 1);
  }
});
