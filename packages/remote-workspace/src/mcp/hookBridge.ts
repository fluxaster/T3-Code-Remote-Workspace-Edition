import { runHookBridgeMain, writeStream } from "./hookBridgeCore.ts";

/**
 * Dedicated CLI entrypoint for the Host-side Hook Bridge (zero filename/symlink heuristic!).
 */
void runHookBridgeMain().catch(async (err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  await writeStream(process.stderr, `[t3-hook-bridge] unhandled error: ${msg}\n`);
  process.exitCode = 0;
});
