import * as NodeAsyncHooks from "node:async_hooks";
import * as Schema from "effect/Schema";

const approvalFailures = {
  APPROVAL_UNAVAILABLE: "No active turn can approve this operation.",
  APPROVAL_EXPIRED: "The approval expired.",
  APPROVAL_HANDLER_UNAVAILABLE: "No approval handler is attached to this thread.",
  APPROVAL_ROUTE_UNAVAILABLE: "No active approval route matches this operation.",
  APPROVAL_CALLBACK_FAILED: "The approval callback failed to return a valid decision.",
  APPROVAL_CANCELLED: "The approval was cancelled.",
  OPERATION_CANCELLED: "The workspace operation was cancelled.",
} as const;

const Decision = Schema.Literals(["accept", "acceptForSession", "decline"]);
export type RemoteApprovalDecision = typeof Decision.Type;
export const isRemoteApprovalDecision = Schema.is(Decision);

// Older bridges treat any fulfilled value other than "decline" as permission to execute.
export class RemoteApprovalError extends Schema.TaggedError<RemoteApprovalError>()(
  "RemoteApprovalError",
  {
    code: Schema.Literals(Object.keys(approvalFailures) as Array<keyof typeof approvalFailures>),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    return `[${this.code}] ${approvalFailures[this.code]}`;
  }
}

const isApprovalError = Schema.is(RemoteApprovalError);

export function approvalCallbackFailure(cause: unknown): RemoteApprovalError {
  return isApprovalError(cause)
    ? cause
    : new RemoteApprovalError({ code: "APPROVAL_CALLBACK_FAILED", cause });
}

export interface ApprovalRpc {
  handleRpc?(request: { rpcId: string; opId: string }, ...args: unknown[]): Promise<unknown>;
}

function legacyErrorCode(reason: RemoteApprovalError["code"]) {
  switch (reason) {
    case "OPERATION_CANCELLED":
    case "APPROVAL_CANCELLED":
      return "EXEC_CANCELLED";
    case "APPROVAL_ROUTE_UNAVAILABLE":
    case "APPROVAL_UNAVAILABLE":
      return "PERMISSION_DENIED";
    default:
      return "INTERNAL_ERROR";
  }
}

const isFailedRpc = Schema.is(
  Schema.Struct({
    ok: Schema.Literal(false),
    errorCode: Schema.String,
    reasonCode: Schema.optional(Schema.String),
  }),
);

function normalizeFailure(result: unknown, failure?: RemoteApprovalError) {
  if (!isFailedRpc(result) || result.reasonCode) return result;
  if (result.errorCode !== "APPROVAL_CALLBACK_FAILED" || !failure) {
    return { ...result, reasonCode: result.errorCode };
  }
  const reasonCode = failure.code;
  const errorCode =
    reasonCode === "APPROVAL_UNAVAILABLE"
      ? "APPROVAL_HANDLER_UNAVAILABLE"
      : reasonCode === "OPERATION_CANCELLED" || reasonCode === "APPROVAL_ROUTE_UNAVAILABLE"
        ? legacyErrorCode(reasonCode)
        : reasonCode;
  return { ...result, errorCode, reasonCode, errorMessage: failure.message };
}

// Older bridges reject handleRpc. Newer ones catch callback errors and collapse unknown
// codes into APPROVAL_CALLBACK_FAILED. Keep the original reason scoped to that RPC.
export function makeApprovalBoundary() {
  const active = new NodeAsyncHooks.AsyncLocalStorage<{ failure?: RemoteApprovalError }>();
  function failure(cause: unknown) {
    const error = approvalCallbackFailure(cause);
    const context = active.getStore();
    if (context) context.failure = error;
    return error;
  }
  function attach(bridge: ApprovalRpc | undefined) {
    if (!bridge?.handleRpc) return;
    const handleRpc = bridge.handleRpc.bind(bridge);
    bridge.handleRpc = (request, ...args) => {
      const context: { failure?: RemoteApprovalError } = {};
      return active.run(context, async () => {
        const started = performance.now();
        try {
          const result = await handleRpc(request, ...args);
          return normalizeFailure(result, context.failure);
        } catch (error) {
          if (!isApprovalError(error)) throw error;
          return {
            type: "ws.rpc.res",
            rpcId: request.rpcId,
            opId: request.opId,
            ok: false,
            errorCode: legacyErrorCode(error.code),
            reasonCode: error.code,
            errorMessage: error.message,
            durationMs: Math.round(performance.now() - started),
          };
        }
      });
    };
  }
  return { attach, failure };
}
