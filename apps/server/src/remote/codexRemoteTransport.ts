/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, t3code/prefer-effect-fn -- Stdio is a callback bridge for remote JSON-RPC requests. */
import * as NodeCrypto from "node:crypto";
import { ProviderApprovalDecision, type CodexSettings } from "@t3tools/contracts";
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
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import {
  isRemoteApprovalDecision,
  RemoteApprovalError,
  type RemoteApprovalDecision,
} from "./remoteApprovalOutcome.ts";
import { resolveRemoteWorkspaceConfig } from "./remoteWorkspaceConfig.ts";
import {
  acquireRemoteResource,
  allowedRemoteDecisions,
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
  readonly allowedDecisions: (
    id: string,
    threadId: string,
  ) => RemoteApprovalReq["allowedDecisions"];
}

const isDecisionList = Schema.is(Schema.Array(ProviderApprovalDecision));
const isApprovalMethod = (method: string): boolean =>
  method === "item/commandExecution/requestApproval" ||
  method === "item/fileChange/requestApproval";

// The generated Codex codecs strip extra keys. Restore the bridge's narrower
// choices only on the matching live request, after the native schema has decoded it.
function withRemoteDecisions<Client extends CodexClient.CodexAppServerClient["Service"]>(
  client: Client,
  turns: NativeTurns,
) {
  const handleServerRequest: Client["handleServerRequest"] = (method, handler) => {
    if (!isApprovalMethod(method)) return client.handleServerRequest(method, handler);
    return client.handleServerRequest(method, (payload) => {
      if ("itemId" in payload && "threadId" in payload && typeof payload.threadId === "string") {
        const id =
          "approvalId" in payload ? (payload.approvalId ?? payload.itemId) : payload.itemId;
        if (typeof id !== "string") return handler(payload);
        const allowedDecisions = turns.allowedDecisions(id, payload.threadId);
        if (allowedDecisions !== undefined) return handler({ ...payload, allowedDecisions });
      }
      return handler(payload);
    });
  };
  return { ...client, handleServerRequest };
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
  return {
    client: nativeTurns ? withRemoteDecisions(client, nativeTurns) : client,
    lease,
    sourceAccount,
    nativeTurns,
  };
});

const textEncoder = new TextEncoder();
const SUBAGENT_TURN_BINDING_MS = 30_000;

interface PendingLocalApproval {
  readonly threadId: string;
  readonly turnId: string;
  readonly allowedDecisions: ReadonlyArray<ProviderApprovalDecision>;
  readonly answer: (decision: unknown) => void;
  readonly cancel: (notify: boolean) => void;
}

interface PendingServerRequest {
  readonly threadId?: string;
  readonly requestId?: string;
  readonly approvalId?: string;
  readonly allowedDecisions?: ReadonlyArray<ProviderApprovalDecision>;
}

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
    const turnWaitersByNativeThread = new Map<string, Set<(turnId: string) => void>>();
    let primaryNativeThreadId: string | undefined;
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Host termination must release callbacks before the owning scope closes.
    const closed = new AbortController();
    const pendingLocalApprovals = new Map<string, PendingLocalApproval>();
    const pendingServerRequests = new Map<string, PendingServerRequest>();

    const registerActiveTurn = (tid: string, turnId: string) => {
      const turnKey = `${tid}:${turnId}`;
      if (closed.signal.aborted || settledNativeTurns.has(turnKey)) return;
      const waiters = turnWaitersByNativeThread.get(tid);
      if (!waiters) primaryNativeThreadId ??= tid;
      activeTurnByNativeThread.set(tid, turnId);
      if (waiters) {
        turnWaitersByNativeThread.delete(tid);
        for (const wake of waiters) wake(turnId);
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
      for (const approval of pendingLocalApprovals.values()) {
        if (approval.threadId === tid && approval.turnId === turnId) approval.cancel(true);
      }
    };

    capture?.(proxy, {
      register: registerActiveTurn,
      settle: settleActiveTurn,
      allowedDecisions(id, threadId) {
        const local = pendingLocalApprovals.get(id);
        if (local?.threadId === threadId) return local.allowedDecisions;
        for (const pending of pendingServerRequests.values()) {
          if (pending.approvalId === id && pending.threadId === threadId) {
            return pending.allowedDecisions;
          }
        }
        return undefined;
      },
    });

    const waitForSubagentTurn = (subTid: string, signal: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        const waiters =
          turnWaitersByNativeThread.get(subTid) ?? new Set<(turnId: string) => void>();
        const finish = (outcome: string | RemoteApprovalError) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          waiters.delete(finish);
          if (waiters.size === 0) turnWaitersByNativeThread.delete(subTid);
          if (typeof outcome === "string") resolve(outcome);
          else reject(outcome);
        };
        const onAbort = () => finish(new RemoteApprovalError({ code: "OPERATION_CANCELLED" }));
        const timer = setTimeout(
          () => finish(new RemoteApprovalError({ code: "APPROVAL_ROUTE_UNAVAILABLE" })),
          SUBAGENT_TURN_BINDING_MS,
        );
        waiters.add(finish);
        turnWaitersByNativeThread.set(subTid, waiters);
        signal.addEventListener("abort", onAbort, { once: true });
      });

    const pushLine = (obj: Record<string, unknown>) => {
      Queue.offerUnsafe(incoming, textEncoder.encode(`${JSON.stringify(obj)}\n`));
    };

    const close = () => {
      if (closed.signal.aborted) return;
      closed.abort();
      pendingServerRequests.clear();
      Queue.endUnsafe(incoming);
    };

    const unsubNotif = proxy.onNotification((method, params) => {
      if (closed.signal.aborted) return;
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
        } else if (
          method === "serverRequest/resolved" ||
          method === "$/cancelRequest" ||
          method === "notifications/cancelled"
        ) {
          const rawId = p.serverRequestId ?? p.requestId ?? p.id;
          if (typeof rawId === "string" || typeof rawId === "number") {
            const id = String(rawId);
            const local = pendingLocalApprovals.get(id);
            const direct = pendingServerRequests.get(id);
            const owner = local?.threadId ?? direct?.threadId;
            if (tid && owner && tid !== owner) return;
            if (local) local.cancel(false);
            const forwarded = direct
              ? id
              : [...pendingServerRequests].find(
                  ([, request]) => request.requestId === id && (!tid || request.threadId === tid),
                )?.[0];
            if (forwarded) pendingServerRequests.delete(forwarded);
            if (local || forwarded) {
              method = "serverRequest/resolved";
              params = { ...p, requestId: forwarded ?? id };
            }
          }
        }
      }
      pushLine({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });

    const unsubServerReq = proxy.onServerRequest(({ serverRequestId, method, params }) => {
      if (closed.signal.aborted) return;
      const fields = params as Record<string, unknown> | undefined;
      const requestId = fields?.requestId;
      const approvalId = fields?.approvalId ?? fields?.itemId;
      pendingServerRequests.set(serverRequestId, {
        ...(isApprovalMethod(method) &&
        typeof approvalId === "string" &&
        isDecisionList(fields?.allowedDecisions)
          ? { approvalId, allowedDecisions: fields.allowedDecisions }
          : {}),
        ...(typeof fields?.threadId === "string" ? { threadId: fields.threadId } : {}),
        ...(typeof requestId === "string" || typeof requestId === "number"
          ? { requestId: String(requestId) }
          : {}),
      });
      pushLine({
        jsonrpc: "2.0",
        id: serverRequestId,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });

    const unsubTerm = proxy.onTerminated((info) => {
      terminationInfo = info;
      close();
    });

    const unsubApproval = opts?.registerApprovalHandler?.(async (req) => {
      const signal = AbortSignal.any([req.signal, closed.signal]);
      if (signal.aborted) throw new RemoteApprovalError({ code: "OPERATION_CANCELLED" });
      const nativeThreadId = req.subagentThreadId ?? primaryNativeThreadId;
      if (!nativeThreadId) throw new RemoteApprovalError({ code: "APPROVAL_ROUTE_UNAVAILABLE" });
      const nativeTurnId =
        activeTurnByNativeThread.get(nativeThreadId) ??
        (req.subagentThreadId ? await waitForSubagentTurn(nativeThreadId, signal) : undefined);
      if (signal.aborted) throw new RemoteApprovalError({ code: "OPERATION_CANCELLED" });
      if (!nativeTurnId || activeTurnByNativeThread.get(nativeThreadId) !== nativeTurnId) {
        throw new RemoteApprovalError({ code: "APPROVAL_ROUTE_UNAVAILABLE" });
      }

      const allowedDecisions = allowedRemoteDecisions(req);
      const localReqId = `local_appr_${NodeCrypto.randomBytes(8).toString("hex")}`;
      const isCommandLike = req.tool === "workspace_exec" || req.tool === "workspace_task_control";
      const targetDisplay = req.clientDisplayPath ?? req.workspaceDir;
      const subPrefix = req.subagentThreadId ? "[Subagent] " : "";

      return new Promise<RemoteApprovalDecision>((resolve, reject) => {
        const finish = (outcome: RemoteApprovalDecision | RemoteApprovalError) => {
          if (!pendingLocalApprovals.delete(localReqId)) return;
          signal.removeEventListener("abort", onAbort);
          if (typeof outcome === "string") resolve(outcome);
          else reject(outcome);
        };
        const cancel = (notify: boolean) => {
          finish(new RemoteApprovalError({ code: "OPERATION_CANCELLED" }));
          if (notify) {
            pushLine({
              jsonrpc: "2.0",
              method: "serverRequest/resolved",
              params: { threadId: nativeThreadId, requestId: localReqId },
            });
          }
        };
        const onAbort = () => cancel(true);
        signal.addEventListener("abort", onAbort, { once: true });
        pendingLocalApprovals.set(localReqId, {
          threadId: nativeThreadId,
          turnId: nativeTurnId,
          allowedDecisions,
          cancel,
          answer(decision) {
            if (decision === "cancel") return cancel(false);
            if (isRemoteApprovalDecision(decision) && allowedDecisions.includes(decision)) {
              finish(decision);
            } else {
              finish(new RemoteApprovalError({ code: "APPROVAL_CALLBACK_FAILED" }));
            }
          },
        });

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
              allowedDecisions,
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
              allowedDecisions,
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
        close();
      }),
    );

    let outgoingBuffer = "";
    const handleOutgoingLine = (line: string) => {
      if (closed.signal.aborted) return;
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
        const local = pendingLocalApprovals.get(idStr);
        if (local) {
          const result = parsed.result as Record<string, unknown> | undefined;
          local.answer(parsed.error ? undefined : result?.decision);
          return;
        }
        // Only requests still owned by this Host can receive a response, including errors.
        if (!pendingServerRequests.delete(idStr)) return;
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
