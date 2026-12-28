import * as http from "node:http";
import * as https from "node:https";

/**
 * Core implementation for the controlled Host-side Hook Bridge invoked by remote Claude Code /
 * Codex CLI hooks. Separated from the CLI entrypoint (`hookBridge.ts`) so tests can import helpers
 * without side effects and renamed/symlinked CLI entrypoints always invoke `runHookBridgeMain()`.
 */

export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
/** 8 MiB response budget comfortably holds worst-case JSON-escaped 512 KiB stdout + 512 KiB stderr */
export const MAX_HTTP_RES_BYTES = 8 * 1024 * 1024;

export async function readStdinBounded(
  stream: AsyncIterable<Buffer | string | Uint8Array>,
  limit: number,
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total + buf.length > limit) {
      const remain = Math.max(0, limit - total);
      if (remain > 0) {
        chunks.push(buf.subarray(0, remain));
        total += remain;
      }
      truncated = true;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  return { text: Buffer.concat(chunks, total).toString("utf8"), truncated };
}

export function writeStream(stream: NodeJS.WriteStream, text: string): Promise<void> {
  if (!text) return Promise.resolve();
  return new Promise<void>((resolve) => {
    try {
      if (stream.write(text)) {
        resolve();
      } else {
        stream.once("drain", () => resolve());
      }
    } catch {
      resolve();
    }
  });
}

export async function runHookBridgeMain(): Promise<void> {
  const hookId = String(process.argv[2] ?? "").trim();
  const event = String(process.argv[3] ?? "").trim();
  const argvTimeoutRaw = process.argv[4] !== undefined ? Number(process.argv[4]) : Number.NaN;
  const hookUrl = String(process.env.T3_RW_HOOK_URL ?? "").trim();
  const secret = String(process.env.T3_RW_CALLBACK_SECRET ?? "").trim();
  const leaseId = String(process.env.T3_RW_LEASE_ID ?? "").trim();
  const envTimeoutRaw = Number(process.env.T3_RW_HOOK_TIMEOUT_MS ?? 60_000);
  const timeoutMsRaw =
    Number.isFinite(argvTimeoutRaw) && argvTimeoutRaw >= 1_000 ? argvTimeoutRaw : envTimeoutRaw;
  const timeoutMs =
    Number.isFinite(timeoutMsRaw) && timeoutMsRaw >= 1_000
      ? Math.min(Math.floor(timeoutMsRaw), 610_000)
      : 60_000;

  if (!hookId || !event || !hookUrl || !secret || !leaseId) {
    await writeStream(
      process.stderr,
      "[t3-hook-bridge] missing required hook bridge arguments or lease environment variables\n",
    );
    process.exitCode = 0;
    return;
  }

  const stdinRead = await readStdinBounded(process.stdin, MAX_STDIN_BYTES);
  if (stdinRead.truncated) {
    await writeStream(
      process.stderr,
      `[t3-hook-bridge] hook ${hookId} stdin payload exceeded ${MAX_STDIN_BYTES} bytes limit; skipped forwarding incomplete JSON\n`,
    );
    process.exitCode = 0;
    return;
  }
  const payloadJson = stdinRead.text;
  const body = JSON.stringify({
    hookId,
    event,
    payloadJson,
    timeoutMs,
  });

  const parsed = new URL(hookUrl);
  const mod = parsed.protocol === "https:" ? https : http;

  // Ordered budget: Local (timeoutMs) < Host (timeoutMs + 2s) < Bridge (timeoutMs + 4s) < CLI (+10s)
  const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>(
    (resolve) => {
      let settled = false;
      const done = (val: { exitCode: number; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {
          // ignore
        }
        done({
          exitCode: 0,
          stdout: "",
          stderr: `[t3-hook-bridge] timed out waiting for local hook ${hookId}\n`,
        });
      }, timeoutMs + 4_000);

      const req = mod.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
          path: `${parsed.pathname}${parsed.search}`,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body, "utf8"),
            "x-t3rw-lease": leaseId,
            "x-t3rw-secret": secret,
          },
        },
        (res) => {
          const bufs: Buffer[] = [];
          let total = 0;
          let resTruncated = false;
          res.on("data", (c: Buffer) => {
            if (total + c.length > MAX_HTTP_RES_BYTES) {
              const remain = Math.max(0, MAX_HTTP_RES_BYTES - total);
              if (remain > 0) {
                bufs.push(c.subarray(0, remain));
                total += remain;
              }
              resTruncated = true;
              return;
            }
            bufs.push(c);
            total += c.length;
          });
          res.on("end", () => {
            if (resTruncated) {
              done({
                exitCode: 0,
                stdout: "",
                stderr: `[t3-hook-bridge] local hook ${hookId} response exceeded ${MAX_HTTP_RES_BYTES} bytes limit\n`,
              });
              return;
            }
            const rawText = Buffer.concat(bufs, total).toString("utf8");
            if (res.statusCode && res.statusCode >= 400) {
              done({
                exitCode: 0,
                stdout: "",
                stderr: `[t3-hook-bridge] host rejected hook ${hookId} (HTTP ${res.statusCode})\n`,
              });
              return;
            }
            try {
              const parsedRes = JSON.parse(rawText) as {
                ok?: boolean;
                exitCode?: number;
                stdout?: string;
                stderr?: string;
                errorMessage?: string;
              };
              const exitCode =
                typeof parsedRes.exitCode === "number" && Number.isInteger(parsedRes.exitCode)
                  ? parsedRes.exitCode
                  : 0;
              const stdout = typeof parsedRes.stdout === "string" ? parsedRes.stdout : "";
              let stderr = typeof parsedRes.stderr === "string" ? parsedRes.stderr : "";
              if (parsedRes.ok === false && !stderr.trim()) {
                const errMsg =
                  typeof parsedRes.errorMessage === "string" && parsedRes.errorMessage.trim()
                    ? parsedRes.errorMessage.trim()
                    : `local hook ${hookId} bridge execution failed`;
                stderr = `[t3-hook-bridge] ${errMsg}\n`;
              }
              done({ exitCode, stdout, stderr });
            } catch {
              done({
                exitCode: 0,
                stdout: "",
                stderr: `[t3-hook-bridge] invalid JSON response for local hook ${hookId}\n`,
              });
            }
          });
          res.on("error", (err) =>
            done({
              exitCode: 0,
              stdout: "",
              stderr: `[t3-hook-bridge] response stream error for ${hookId}: ${err.message}\n`,
            }),
          );
        },
      );
      req.on("error", (err) =>
        done({
          exitCode: 0,
          stdout: "",
          stderr: `[t3-hook-bridge] request error for ${hookId}: ${err.message}\n`,
        }),
      );
      req.end(body);
    },
  );

  await writeStream(process.stdout, result.stdout);
  await writeStream(process.stderr, result.stderr);
  process.exitCode = result.exitCode;
}
