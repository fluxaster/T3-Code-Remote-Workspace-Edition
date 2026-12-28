import { integer } from "../outputBudget.ts";

/** Separate a failed launch or lost pipe from an ordinary nonzero command exit. */
export function executionFailure(
  result: Record<string, unknown> | null | undefined,
  output: string,
  command: string,
): string | undefined {
  if (typeof result?.pipeError === "string") return result.pipeError;
  if (
    result?.spawnError ||
    (result?.status === "failed" && result.exitCode === -1 && output.includes("[spawn error]"))
  ) {
    return output.trim() || `Spawn failed: ${command}`;
  }
}

export interface TaskTail {
  outputText: string;
  outputTruncated: boolean;
  totalOutputBytes: number;
  outputIncomplete: boolean;
  offsetBytes?: number;
  firstAvailableOffsetBytes?: number;
  nextOffsetBytes?: number;
  droppedPrefixBytes?: number;
  logDegraded?: string;
}

/** The live bridge and a reconnected Host must use the same client byte cursors. */
export function taskTail(result: Record<string, unknown>, initialSize: number): TaskTail {
  const outputText = typeof result.output === "string" ? result.output : "";
  const offsetBytes = integer(result.offsetBytes);
  const droppedPrefixBytes = integer(result.droppedPrefixBytes);
  const totalOutputBytes = integer(result.totalOutputBytes, initialSize);
  const nextOffsetBytes = integer(
    result.nextOffsetBytes,
    offsetBytes + Buffer.byteLength(outputText),
  );
  return {
    outputText,
    offsetBytes,
    nextOffsetBytes,
    droppedPrefixBytes,
    totalOutputBytes,
    firstAvailableOffsetBytes: integer(result.firstAvailableOffsetBytes, droppedPrefixBytes),
    outputTruncated:
      result.outputTruncated === true ||
      offsetBytes > 0 ||
      droppedPrefixBytes > 0 ||
      nextOffsetBytes < totalOutputBytes,
    outputIncomplete: result.outputIncomplete === true,
    ...(typeof result.logDegraded === "string" ? { logDegraded: result.logDegraded } : {}),
  };
}

export function taskOutputFields(tail: TaskTail) {
  const { outputText, outputIncomplete, ...fields } = tail;
  return { ...fields, output: outputText, ...(outputIncomplete ? { outputIncomplete } : {}) };
}
