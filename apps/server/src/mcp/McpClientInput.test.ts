import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema } from "effect/ai";
import { askApproval, approvalReason } from "./McpClientInput.ts";

const ask = (elicitation: ReturnType<McpSchema.McpReverseClient["elicit"]>) => {
  const context = {
    clientId: 1,
    clientCapabilities: { elicitation: { form: {} } },
    protocolVersion: "2025-06-18",
    clientInfo: { name: "approval-test", version: "1" },
  } as const;
  return askApproval({ key: "action", state: "first", message: "Continue?" }).pipe(
    Effect.provideService(McpSchema.McpRequestContext, context),
    Effect.provideService(McpSchema.McpServerClient, {
      ...context,
      initializePayload: { ...context, capabilities: context.clientCapabilities },
      getClient: Effect.succeed({
        listRoots: () => Effect.die("unused"),
        createMessage: () => Effect.die("unused"),
        elicit: () => elicitation,
      }),
    }),
  );
};
it.effect("distinguishes accepted, declined, cancelled, timed out and disconnected requests", () =>
  Effect.gen(function* () {
    expect(yield* ask(Effect.succeed(new McpSchema.ElicitAcceptResult({ action: "accept" })))).toBe(
      "accepted",
    );
    for (const action of ["cancel", "decline"] as const) {
      const answer = yield* ask(Effect.succeed(new McpSchema.ElicitDeclineResult({ action })));
      expect(answer).toBe(action === "cancel" ? "cancelled" : "declined");
      if (answer === "accepted" || answer === "asked") throw new Error("Expected a refusal");
      expect(approvalReason(answer)).toBe(
        action === "cancel" ? "APPROVAL_CANCELLED" : "APPROVAL_REJECTED",
      );
    }
    const pending = yield* ask(Effect.never).pipe(Effect.forkChild);
    yield* TestClock.adjust("10 minutes");
    expect(yield* Fiber.join(pending)).toBe("expired");
    const unavailable = new McpSchema.McpReverseOperationError({
      operation: "elicitation/create",
      cause: new Error("disconnect"),
    });
    expect(yield* ask(Effect.fail(unavailable))).toBe("unavailable");
    expect(yield* ask(Effect.die("closed"))).toBe("unavailable");
    expect(approvalReason("expired")).toBe("APPROVAL_EXPIRED");
    expect(approvalReason("unavailable")).toBe("APPROVAL_UNAVAILABLE");
  }),
);
