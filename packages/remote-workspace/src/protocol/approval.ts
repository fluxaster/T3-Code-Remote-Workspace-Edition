export type ApprovalDecision = "accept" | "acceptForSession" | "decline";
export type ApprovalResponse = ApprovalDecision | "cancel" | "expired" | "unavailable";

export const APPROVAL_ERRORS = [
  "APPROVAL_REJECTED",
  "APPROVAL_CANCELLED",
  "APPROVAL_EXPIRED",
  "APPROVAL_HANDLER_UNAVAILABLE",
  "APPROVAL_CALLBACK_FAILED",
] as const;
export type ApprovalError = (typeof APPROVAL_ERRORS)[number];

export interface ApprovalPolicy {
  allowedDecisions?: readonly ApprovalDecision[];
  approvalTimeoutMs?: number;
}

export function allowedApprovalDecisions(
  tool: string,
  args: Record<string, unknown>,
  perCall: boolean,
  hostChoices?: readonly ApprovalDecision[],
): readonly ApprovalDecision[] {
  const single =
    perCall ||
    tool === "workspace_exec" ||
    tool === "workspace_delete" ||
    tool === "workspace_save_media" ||
    (tool === "workspace_task_control" && args.action === "kill") ||
    (tool === "workspace_move" && Boolean(args.overwrite));
  const choices: ApprovalDecision[] = single
    ? ["accept", "decline"]
    : ["accept", "acceptForSession", "decline"];
  return Object.freeze(
    hostChoices ? choices.filter((value) => hostChoices.includes(value)) : choices,
  );
}

// Return an explicit approval outcome before the transport deadline can obscure its origin.
export function approvalBudgetMs(rpcTimeoutMs: number): number {
  return Math.max(1, Math.min(180_000, rpcTimeoutMs - Math.min(5000, Math.ceil(rpcTimeoutMs / 5))));
}
