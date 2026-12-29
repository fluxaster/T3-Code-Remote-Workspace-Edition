import type { ApprovalDecision, ApprovalError, ApprovalResponse } from "../protocol/approval.ts";
import type { WorkspaceApprovalState, WorkspaceToolName } from "../protocol/types.ts";

export type ReportApproval = (state: WorkspaceApprovalState["state"]) => void;

export interface ClientApprovalRequest {
  threadId: string;
  leaseId: string;
  leaseGeneration?: number;
  opId?: string;
  workspaceDir: string;
  tool: WorkspaceToolName;
  args: Record<string, unknown>;
  clientDisplayPath?: string;
  isOutsideWorkspace?: boolean;
  canAcceptForSession: boolean;
  allowedDecisions: readonly ApprovalDecision[];
  subagentThreadId?: string;
  signal: AbortSignal;
}
export type ClientApprovalCallback = (req: ClientApprovalRequest) => Promise<ApprovalResponse>;

type Outcome =
  | { ok: true; decision: "accept" | "acceptForSession" }
  | { ok: false; errorCode: ApprovalError; errorMessage: string };
const messages: Record<ApprovalError, string> = {
  APPROVAL_REJECTED: "User declined the operation.",
  APPROVAL_CANCELLED: "Approval was cancelled before execution.",
  APPROVAL_EXPIRED: "Approval expired. Submit a new request to continue.",
  APPROVAL_HANDLER_UNAVAILABLE:
    "No approval handler is available. Connect an approval client and retry.",
  APPROVAL_CALLBACK_FAILED: "Approval handler failed. Reopen the approval client and retry.",
};
function failure(code: ApprovalError): Outcome {
  return { ok: false, errorCode: code, errorMessage: messages[code] };
}

function classify(error: unknown): ApprovalError {
  const detail = error as { code?: unknown; name?: string } | undefined;
  if (detail?.code === "APPROVAL_EXPIRED" || detail?.name === "TimeoutError")
    return "APPROVAL_EXPIRED";
  if (detail?.code === "APPROVAL_CANCELLED" || detail?.name === "AbortError")
    return "APPROVAL_CANCELLED";
  if (detail?.code === "APPROVAL_HANDLER_UNAVAILABLE") return "APPROVAL_HANDLER_UNAVAILABLE";
  return "APPROVAL_CALLBACK_FAILED";
}

export async function requestApproval(
  callback: ClientApprovalCallback | undefined,
  request: Omit<ClientApprovalRequest, "canAcceptForSession">,
  timeoutMs = 180_000,
  report?: ReportApproval,
): Promise<Outcome> {
  if (!callback || !request.allowedDecisions.length) return failure("APPROVAL_HANDLER_UNAVAILABLE");
  const deadline = new AbortController();
  const signal = AbortSignal.any([request.signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  timer.unref();
  const aborted = () =>
    failure(deadline.signal.aborted ? "APPROVAL_EXPIRED" : "APPROVAL_CANCELLED");
  let cancel!: () => void;
  const interruption = new Promise<Outcome>((resolve) => {
    cancel = () => resolve(aborted());
  });
  try {
    if (signal.aborted) return aborted();
    signal.addEventListener("abort", cancel, { once: true });
    const canAcceptForSession = request.allowedDecisions.includes("acceptForSession");
    report?.("waiting");
    const decision = await Promise.race([
      callback({ ...request, signal, canAcceptForSession }),
      interruption,
    ]);
    if (signal.aborted) return aborted();
    if (typeof decision !== "string") return failure("APPROVAL_CALLBACK_FAILED");
    if (decision === "cancel") return failure("APPROVAL_CANCELLED");
    if (decision === "expired") return failure("APPROVAL_EXPIRED");
    if (decision === "unavailable") return failure("APPROVAL_HANDLER_UNAVAILABLE");
    if (decision === "decline") return failure("APPROVAL_REJECTED");
    // Older clients may ask to remember a single-use approval. Never cache it.
    const effective = decision === "acceptForSession" && !canAcceptForSession ? "accept" : decision;
    if (!request.allowedDecisions.includes(effective)) return failure("APPROVAL_CALLBACK_FAILED");
    report?.("approved");
    return { ok: true, decision: effective };
  } catch (error) {
    return signal.aborted ? aborted() : failure(classify(error));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
