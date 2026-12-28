import type { ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

type Pipe = "stdin" | "stdout" | "stderr";

/** A stream error is also emitted on its readline interface. Own both for the child lifetime. */
export function guardChildPipes(
  child: ChildProcess,
  fail: (stream: Pipe, error: Error) => void,
): (stream: "stdout" | "stderr") => Interface {
  let failed = false;
  const handler = (stream: Pipe) => (error: Error) => {
    if (failed) return;
    failed = true;
    try {
      fail(stream, error);
    } catch (handlerError) {
      process.emitWarning(
        handlerError instanceof Error ? handlerError : String(handlerError),
        "ChildPipeHandlerError",
      );
    }
  };
  for (const stream of ["stdin", "stdout", "stderr"] as const) {
    child[stream]?.on("error", handler(stream));
  }
  return (stream) => {
    const input = child[stream];
    if (!input) throw new Error(`Missing child ${stream} pipe`);
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on("error", handler(stream));
    return lines;
  };
}
