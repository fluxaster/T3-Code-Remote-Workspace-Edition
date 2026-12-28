/** Cancellation remains active until process termination has been verified. */
export function isActiveTaskStatus(status: string): boolean {
  return status === "running" || status === "cancelling" || status === "cancellation-failed";
}

export function stopFailureMessage(timedOut: boolean, command: string): string {
  const reason = timedOut ? "Timeout stop failed" : "Stop failed";
  return `${reason}; process still running (${command}). Retry tasks/cancel or kill via workspace_task_control.`;
}
