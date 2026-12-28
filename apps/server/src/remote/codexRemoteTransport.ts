/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, t3code/prefer-effect-fn -- Stdio is a callback bridge for remote JSON-RPC requests. */
import * as NodeCrypto from "node:crypto";
import type { CodexSettings } from "@t3tools/contracts";
import type { SessionPurpose } from "@t3tools/remote-workspace/client";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type {
  CodexAppServerClientFactoryShape,
  CodexAppServerClientOpenInput,
} from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { resolveRemoteWorkspaceConfig } from "./remoteWorkspaceConfig.ts";
import {
  acquireRemoteResource,
  remoteSessionAccount,
  makeScopedRemoteWorkspaceRuntime,
  type RemoteWorkspaceRuntime,
  type RemoteApprovalReq,
  type RemoteApprovalHandler,
  type RemoteCodexProxyHandleLike,
} from "./remoteWorkspaceRuntime.ts";
import packageJson from "../../package.json" with { type: "json" };

function formatCommandForApproval(args: Record<string, unknown>, tool: string): string {
  if (Array.isArray(args.argv) && args.argv.length > 0) {
    // Preserve exact argv token boundaries using shell-safe quoting so spaces inside args aren't ambiguous!
    return args.argv
      .map((arg) => {
        const s = String(arg);
        return /[\s"'\\]/.test(s) ? JSON.stringify(s) : s;
      })
      .join(" ");
  }
  if (typeof args.command === "string" && args.command.trim()) {
    return args.command;
  }
  return `${tool} ${JSON.stringify(args)}`;
}

function formatFileOpReason(req: RemoteApprovalReq): string {
  const subPrefix = req.subagentThreadId ? "[Subagent] " : "";
  const scopePrefix = req.isOutsideWorkspace ? "[Outside workspace] " : "";
  const target = req.clientDisplayPath ?? req.workspaceDir;
  switch (req.tool) {
    case "workspace_delete":
      return `${subPrefix}${scopePrefix}DELETE (move to trash): ${target}`;
    case "workspace_move":
      return `${subPrefix}${scopePrefix}MOVE${req.args.overwrite ? " (OVERWRITE)" : ""}: ${String(req.args.from ?? "")} -> ${String(req.args.to ?? "")}`;
    case "workspace_write_file":
      return `${subPrefix}${scopePrefix}WRITE file: ${target}`;
    case "workspace_edit_file":
      return `${subPrefix}${scopePrefix}EDIT file: ${target}`;
    case "workspace_mkdir":
      return `${subPrefix}${scopePrefix}CREATE directory: ${target}`;
    case "workspace_read_file":
    case "workspace_list_dir":
    case "workspace_stat":
    case "workspace_glob":
    case "workspace_grep":
    case "workspace_view_image":
      return `${subPrefix}${scopePrefix}READ (${req.tool}): ${target}`;
    default:
      return `${subPrefix}${scopePrefix}${req.tool} on ${target}`;
  }
}

interface NativeTurns {
  readonly register: (threadId: string, turnId: string) => void;
  readonly settle: (threadId: string, turnId: string) => void;
}

const CaptureLease = Context.Reference<
  ((proxy: RemoteCodexProxyHandleLike, turns: NativeTurns) => void) | undefined
>("t3/remote/CodexLease", { defaultValue: () => undefined });

export const openCodexSession = Effect.fn("CodexTransport.openSession")(function* (
  factory: CodexAppServerClientFactoryShape,
  input: CodexAppServerClientOpenInput,
) {
  const runtime = input.remoteWorkspace;
  const settings = input.settings;
  // Older clients verify the requested account at open but omit it from the handle.
  // Pin a resolved default for this open only so it cannot drift between lookup and ACK.
  const resolved = runtime ? yield* runtime.resolveCodexAccount(settings) : undefined;
  const accountId = settings.remoteAccountId.trim() || resolved?.accountId;
  let lease: RemoteCodexProxyHandleLike | undefined;
  let nativeTurns: NativeTurns | undefined;
  const client = yield* factory
    .open(
      accountId && runtime
        ? { ...input, settings: { ...settings, remoteAccountId: accountId } }
        : input,
    )
    .pipe(
      Effect.provideService(CaptureLease, (proxy, turns) => {
        lease = proxy;
        nativeTurns = turns;
      }),
    );
  const opened = lease?.resolvedAccountId ?? lease?.accountId ?? accountId;
  const sourceAccount =
    runtime &&
    remoteSessionAccount({
      resolvedAccountId: opened,
      resolvedAccountEmail:
        lease?.resolvedAccountEmail ??
        (resolved?.accountId.trim().toLowerCase() === opened?.trim().toLowerCase()
          ? resolved?.email
          : undefined),
    });
  return { client, lease, sourceAccount, nativeTurns };
});

const textEncoder = new TextEncoder();

export function makeRemoteCodexStdio(
  proxy: RemoteCodexProxyHandleLike,
  opts?: {
    registerApprovalHandler?: (handler: RemoteApprovalHandler) => () => void;
  },
): Effect.Effect<
  {
    readonly stdio: Stdio.Stdio;
    readonly terminationError: Effect.Effect<CodexError.CodexAppServerError>;
  },
  never,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const capture = yield* CaptureLease;
    // Per-stdio TextDecoder instance (never share streaming decoder state across sessions!)
    const textDecoder = new TextDecoder();
    const incoming = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
    let terminationInfo: { code: number | null; reason: string } = {
      code: 1,
      reason: "Remote Codex proxy session closed",
    };

    // Track active & settled native turns cleanly so late turn/start responses NEVER revive settled turns! (Fixes P0-07!)
    const activeTurnByNativeThread = new Map<string, string>();
    const settledNativeTurns = new Set<string>();
    const turnWaitersByNativeThread = new Map<string, Set<() => void>>();
    let primaryNativeThreadId: string | undefined;

    const pendingLocalApprovals = new Map<
      string,
      (decision: "accept" | "acceptForSession" | "decline") => void
    >();
    // Track finalized/cancelled local approval IDs so late user clicks NEVER leak into remote server_response! (Fixes P1-06!)
    const settledLocalApprovalIds = new Set<string>();
    const markLocalApprovalSettled = (id: string) => {
      settledLocalApprovalIds.add(id);
      if (settledLocalApprovalIds.size > 1000) {
        const oldest = settledLocalApprovalIds.values().next().value;
        if (oldest) settledLocalApprovalIds.delete(oldest);
      }
    };

    const registerActiveTurn = (tid: string, turnId: string) => {
      const turnKey = `${tid}:${turnId}`;
      if (settledNativeTurns.has(turnKey)) return;
      primaryNativeThreadId ??= tid;
      activeTurnByNativeThread.set(tid, turnId);
      const waiters = turnWaitersByNativeThread.get(tid);
      if (waiters) {
        for (const wake of waiters) wake();
        turnWaitersByNativeThread.delete(tid);
      }
    };

    const settleActiveTurn = (tid: string, turnId: string) => {
      const turnKey = `${tid}:${turnId}`;
      settledNativeTurns.add(turnKey);
      if (settledNativeTurns.size > 2000) {
        const oldest = settledNativeTurns.values().next().value;
        if (oldest) settledNativeTurns.delete(oldest);
      }
      if (activeTurnByNativeThread.get(tid) === turnId) {
        activeTurnByNativeThread.delete(tid);
      }
    };

    capture?.(proxy, { register: registerActiveTurn, settle: settleActiveTurn });

    const waitForSubagentTurn = async (
      subTid: string,
      signal: AbortSignal,
    ): Promise<string | undefined> => {
      const immediate = activeTurnByNativeThread.get(subTid);
      if (immediate) return immediate;
      if (signal.aborted) return undefined;
      return new Promise<string | undefined>((resolve) => {
        let done = false;
        const finish = (val: string | undefined) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          const set = turnWaitersByNativeThread.get(subTid);
          set?.delete(onWake);
          if (set && set.size === 0) turnWaitersByNativeThread.delete(subTid);
          resolve(val);
        };
        const onWake = () => finish(activeTurnByNativeThread.get(subTid));
        const onAbort = () => finish(undefined);
        const timer = setTimeout(() => finish(activeTurnByNativeThread.get(subTid)), 500);
        let set = turnWaitersByNativeThread.get(subTid);
        if (!set) {
          set = new Set();
          turnWaitersByNativeThread.set(subTid, set);
        }
        set.add(onWake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const pushLine = (obj: Record<string, unknown>) => {
      Queue.offerUnsafe(incoming, textEncoder.encode(`${JSON.stringify(obj)}\n`));
    };

    const unsubNotif = proxy.onNotification((method, params) => {
      if (params && typeof params === "object") {
        const p = params as Record<string, unknown>;
        const tid = typeof p.threadId === "string" ? p.threadId : undefined;
        const turn = p.turn as Record<string, unknown> | undefined;
        const turnId =
          typeof p.turnId === "string"
            ? p.turnId
            : typeof turn?.id === "string"
              ? turn.id
              : undefined;
        if (method === "turn/started" && tid && turnId) {
          registerActiveTurn(tid, turnId);
        } else if (method === "turn/completed" && tid && turnId) {
          settleActiveTurn(tid, turnId);
        }
      }
      pushLine({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });

    const unsubServerReq = proxy.onServerRequest(({ serverRequestId, method, params }) => {
      pushLine({
        jsonrpc: "2.0",
        id: serverRequestId,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });

    const unsubTerm = proxy.onTerminated((info) => {
      terminationInfo = info;
      for (const [id, resolve] of pendingLocalApprovals.entries()) {
        markLocalApprovalSettled(id);
        resolve("decline");
      }
      pendingLocalApprovals.clear();
      Queue.endUnsafe(incoming);
    });

    const unsubApproval = opts?.registerApprovalHandler?.(async (req) => {
      if (req.signal.aborted) return "decline";

      // Strict attribution (Fixes P0-07!):
      // Subagent approvals MUST bind to that subagent's own active turn — NEVER fall back to root agent!
      let nativeThreadId: string | undefined;
      let nativeTurnId: string | undefined;
      if (req.subagentThreadId) {
        nativeThreadId = req.subagentThreadId;
        nativeTurnId = await waitForSubagentTurn(req.subagentThreadId, req.signal);
      } else {
        nativeThreadId = primaryNativeThreadId;
        nativeTurnId = nativeThreadId ? activeTurnByNativeThread.get(nativeThreadId) : undefined;
      }
      if (!nativeThreadId || !nativeTurnId || req.signal.aborted) {
        return "decline";
      }

      const localReqId = `local_appr_${NodeCrypto.randomBytes(8).toString("hex")}`;
      const isCommandLike = req.tool === "workspace_exec" || req.tool === "workspace_task_control";
      const targetDisplay = req.clientDisplayPath ?? req.workspaceDir;
      const subPrefix = req.subagentThreadId ? "[Subagent] " : "";

      return new Promise<"accept" | "acceptForSession" | "decline">((resolve) => {
        let settled = false;
        const finish = (decision: "accept" | "acceptForSession" | "decline") => {
          if (settled) return;
          settled = true;
          pendingLocalApprovals.delete(localReqId);
          markLocalApprovalSettled(localReqId);
          req.signal.removeEventListener("abort", onAbort);
          resolve(decision);
        };
        const onAbort = () => finish("decline");
        req.signal.addEventListener("abort", onAbort, { once: true });
        pendingLocalApprovals.set(localReqId, finish);

        if (isCommandLike) {
          const scopePrefix = req.isOutsideWorkspace ? "[Outside workspace] " : "";
          pushLine({
            jsonrpc: "2.0",
            id: localReqId,
            method: "item/commandExecution/requestApproval",
            params: {
              approvalId: localReqId,
              itemId: localReqId,
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              startedAtMs: Date.now(),
              command: formatCommandForApproval(req.args, req.tool),
              cwd: targetDisplay,
              reason: `${subPrefix}${scopePrefix}Local workspace ${req.tool} on ${targetDisplay}`,
            },
          });
        } else {
          pushLine({
            jsonrpc: "2.0",
            id: localReqId,
            method: "item/fileChange/requestApproval",
            params: {
              itemId: localReqId,
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              startedAtMs: Date.now(),
              reason: formatFileOpReason(req),
            },
          });
        }
      });
    });

    yield* Scope.addFinalizer(
      yield* Scope.Scope,
      Effect.sync(() => {
        unsubApproval?.();
        unsubNotif();
        unsubServerReq();
        unsubTerm();
        for (const [id, resolve] of pendingLocalApprovals.entries()) {
          markLocalApprovalSettled(id);
          resolve("decline");
        }
        pendingLocalApprovals.clear();
        Queue.endUnsafe(incoming);
      }),
    );

    let outgoingBuffer = "";
    const handleOutgoingLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const id = parsed.id as string | number | undefined;
      const method = typeof parsed.method === "string" ? parsed.method : undefined;

      // 1) Client -> Host JSON-RPC Request
      if (id !== undefined && method) {
        void proxy
          .request(method, parsed.params)
          .then((result) => {
            if (result && typeof result === "object") {
              const r = result as Record<string, unknown>;
              if (method === "thread/start") {
                const tid = (r.thread as Record<string, unknown> | undefined)?.id;
                if (typeof tid === "string" && tid) {
                  // Always sync primaryNativeThreadId on new thread/start to match Host CodexProxySession (Fixes P0-R7 ②!)
                  primaryNativeThreadId = tid;
                }
              } else if (method === "thread/resume" && !primaryNativeThreadId) {
                const tid = (r.thread as Record<string, unknown> | undefined)?.id;
                if (typeof tid === "string" && tid) {
                  primaryNativeThreadId = tid;
                }
              } else if (method === "turn/start") {
                const reqParams = parsed.params as Record<string, unknown> | undefined;
                const tid =
                  typeof reqParams?.threadId === "string"
                    ? reqParams.threadId
                    : primaryNativeThreadId;
                const turnId = (r.turn as Record<string, unknown> | undefined)?.id;
                if (tid && typeof turnId === "string" && turnId) {
                  registerActiveTurn(tid, turnId);
                }
              }
            }
            pushLine({ jsonrpc: "2.0", id, result: result ?? null });
          })
          .catch((err: unknown) => {
            const errObj =
              err && typeof err === "object"
                ? (err as {
                    code?: number;
                    message?: string;
                    data?: unknown;
                    outcomeUnconfirmed?: boolean;
                  })
                : {};
            // Pre-flag clients only annotate lost turn/start replies.
            const lostReply =
              (method === "turn/steer" || method === "turn/interrupt") &&
              (errObj.code === -32001 ||
                errObj.message?.startsWith("Disconnected while waiting for Codex RPC ("));
            pushLine({
              jsonrpc: "2.0",
              id,
              error: {
                code: typeof errObj.code === "number" ? errObj.code : -32000,
                message:
                  typeof errObj.message === "string"
                    ? errObj.message
                    : err instanceof Error
                      ? err.message
                      : String(err),
                ...(errObj.outcomeUnconfirmed === true || lostReply
                  ? {
                      data: {
                        ...(typeof errObj.data === "object" ? errObj.data : {}),
                        outcomeUnconfirmed: true,
                      },
                    }
                  : errObj.data !== undefined
                    ? { data: errObj.data }
                    : {}),
              },
            });
          });
        return;
      }

      // 2) Client -> Host JSON-RPC Notification
      if (id === undefined && method) {
        try {
          proxy.notify(method, parsed.params);
        } catch {
          // ignore if closing
        }
        return;
      }

      // 3) Client -> Host Response to a Server Request
      if (id !== undefined && !method) {
        const idStr = String(id);
        // Intercept BOTH active AND already-settled local approvals so late replies NEVER reach 107! (Fixes P1-06!)
        if (idStr.startsWith("local_appr_") || settledLocalApprovalIds.has(idStr)) {
          const localResolver = pendingLocalApprovals.get(idStr);
          if (localResolver) {
            const resObj =
              parsed.result && typeof parsed.result === "object"
                ? (parsed.result as Record<string, unknown>)
                : undefined;
            const decisionRaw = resObj?.decision;
            if (decisionRaw === "accept") {
              localResolver("accept");
            } else if (decisionRaw === "acceptForSession") {
              localResolver("acceptForSession");
            } else {
              localResolver("decline");
            }
          }
          return;
        }
        if (parsed.error && typeof parsed.error === "object") {
          const errObj = parsed.error as { code?: number; message?: string; data?: unknown };
          proxy.respondServerRequestError(idStr, {
            code: typeof errObj.code === "number" ? errObj.code : -32000,
            message:
              typeof errObj.message === "string" ? errObj.message : "Client rejected request",
            ...(errObj.data !== undefined ? { data: errObj.data } : {}),
          });
        } else {
          proxy.respondServerRequest(idStr, parsed.result ?? {});
        }
      }
    };

    const stdio = Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(incoming),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            outgoingBuffer +=
              typeof chunk === "string" ? chunk : textDecoder.decode(chunk, { stream: true });
            let nl = outgoingBuffer.indexOf("\n");
            while (nl !== -1) {
              const line = outgoingBuffer.slice(0, nl);
              outgoingBuffer = outgoingBuffer.slice(nl + 1);
              handleOutgoingLine(line);
              nl = outgoingBuffer.indexOf("\n");
            }
          }),
        ),
      stderr: () => Sink.drain,
    });

    const terminationError = Effect.sync(
      () =>
        new CodexError.CodexAppServerProcessExitedError({
          ...(terminationInfo.code !== null ? { code: terminationInfo.code } : {}),
          stderr: terminationInfo.reason,
        }),
    );

    return { stdio, terminationError };
  });
}

export const withRemoteCodexAppServerClient = Effect.fn("RemoteCodex.withAppServerClient")(
  function* (
    settings: CodexSettings,
    cwd: string,
    options?: {
      readonly remoteWorkspace?: RemoteWorkspaceRuntime;
      readonly allowedAttachmentDirs?: ReadonlyArray<string>;
      readonly purpose?: SessionPurpose;
      readonly allowWorkspaceTools?: boolean;
    },
  ) {
    const runtime =
      options?.remoteWorkspace ?? (yield* makeScopedRemoteWorkspaceRuntime(undefined));
    const purpose: SessionPurpose = options?.purpose ?? "health-check";
    const onError = (cause: unknown) =>
      new CodexError.CodexAppServerProcessExitedError({
        code: 1,
        stderr: cause instanceof Error ? cause.message : String(cause),
      });
    const cfg = yield* Effect.try({
      try: () => resolveRemoteWorkspaceConfig(settings, "Codex", runtime.stateDir),
      catch: onError,
    });
    const pooled = yield* runtime.acquireScoped(cfg, onError);
    const accountId = settings.remoteAccountId?.trim();
    const proxy = yield* acquireRemoteResource(
      () =>
        pooled.entry.client.openCodexProxy({
          threadId: `probe_${NodeCrypto.randomBytes(6).toString("hex")}`,
          primaryDir: cwd || process.cwd(),
          ...(accountId ? { accountId } : {}),
          runtimeMode: "approval-required",
          purpose,
          ...(options?.allowWorkspaceTools !== undefined
            ? { allowWorkspaceTools: options.allowWorkspaceTools }
            : {}),
          autoDiscoverInstructions: false,
          ...(options?.allowedAttachmentDirs
            ? { allowedAttachmentDirs: options.allowedAttachmentDirs }
            : {}),
        }),
      (opened) => opened.close(false),
      onError,
    );
    const { stdio, terminationError } = yield* makeRemoteCodexStdio(proxy);
    const client = yield* CodexClient.make(stdio, {}, terminationError);
    const initialize = yield* client.request("initialize", {
      clientInfo: { name: "T3 Code", title: "T3 Code", version: packageJson.version },
      capabilities: { experimentalApi: true },
    });
    yield* client.notify("initialized", undefined);
    return { client, initialize };
  },
);
