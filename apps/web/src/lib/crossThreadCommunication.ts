import {
  CommandId,
  dispatchTargetSnapshot,
  PROVIDER_DISPLAY_NAMES,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
  type ProviderDriverKind,
  type ResponseContextRecord,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { ensureInlineContextReferences } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { CrossThreadDispatch } from "@t3tools/client-runtime/state/cross-thread-send";
import { graphemeCutIndex } from "@t3tools/shared/String";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
export { selectCrossThreadTargetGroups } from "@t3tools/client-runtime/state/cross-thread-targets";

import { useComposerDraftStore } from "~/composerDraftStore";
import { threadContextReference, withReplyReference } from "~/lib/composerContextRecords";
import { newMessageId, randomUUID } from "~/lib/utils";
import { formatProviderDriverKindLabel } from "~/providerModels";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";

export type CrossThreadSenderRelation = "parent" | "child" | "peer";

/**
 * Classifies how a cross-thread sender relates to the currently viewed thread:
 * - `"parent"` when the sender is the current thread's `attachedParentThreadId`;
 * - `"child"` when the sender is attached under the current thread (`sender.attachedParentThreadId === currentThreadId`);
 * - `"peer"` for any other cross-thread or linked-environment message.
 */
export function classifyCrossThreadSender(input: {
  readonly currentThreadId: ThreadId | null | undefined;
  readonly currentAttachedParentThreadId: ThreadId | null | undefined;
  readonly senderThreadId: ThreadId | null | undefined;
  readonly senderAttachedParentThreadId: ThreadId | null | undefined;
  readonly isLinkedEnvironment?: boolean | undefined;
}): CrossThreadSenderRelation | null {
  if (!input.senderThreadId && !input.isLinkedEnvironment) {
    return null;
  }
  if (input.isLinkedEnvironment) {
    return "peer";
  }
  if (
    input.currentAttachedParentThreadId != null &&
    input.senderThreadId === input.currentAttachedParentThreadId
  ) {
    return "parent";
  }
  if (
    input.currentThreadId != null &&
    input.senderAttachedParentThreadId != null &&
    input.senderAttachedParentThreadId === input.currentThreadId
  ) {
    return "child";
  }
  return "peer";
}

const MAX_CONCLUSION_CHARS = 600;

/** Default summary limit when forwarding a long assistant reply to another session. */
export const CROSS_THREAD_REPLY_SUMMARY_LIMIT = 1200;

/**
 * Resolves the body text for forwarding an assistant reply, defaulting to a concise
 * ~1200-char summary when the reply exceeds the limit unless `includeFullText` is enabled.
 */
export function resolveCrossThreadReplyBody(
  text: string,
  options?: { readonly includeFullText?: boolean; readonly maxChars?: number },
): {
  readonly bodyText: string;
  readonly isTruncated: boolean;
  readonly fullLength: number;
} {
  const normalized = text.trim();
  const maxChars = options?.maxChars ?? CROSS_THREAD_REPLY_SUMMARY_LIMIT;
  const points = Array.from(normalized);
  const isTruncated = points.length > maxChars && !options?.includeFullText;
  return {
    bodyText: isTruncated ? truncatePoints(points, maxChars) : normalized,
    isTruncated,
    fullLength: points.length,
  };
}

type AssistantConclusionCandidate =
  | {
      readonly type: string;
      readonly status: string;
      readonly text?: string | null | undefined;
    }
  | {
      readonly item: {
        readonly type: string;
        readonly status: string;
        readonly text?: string | null | undefined;
      };
    };

/**
 * Extracts a concise summary from the latest completed assistant message in `items`.
 * Returns `null` when no completed non-empty assistant response exists.
 */
export function extractLatestAssistantConclusion(
  items: ReadonlyArray<AssistantConclusionCandidate>,
  maxChars = MAX_CONCLUSION_CHARS,
): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const entry = items[index];
    if (!entry) continue;
    const item = "item" in entry ? entry.item : entry;
    if (item.type !== "assistant_message" || item.status !== "completed") {
      continue;
    }
    const trimmed = (typeof item.text === "string" ? item.text : "").trim();
    if (trimmed.length === 0) continue;
    return truncateCrossThreadText(trimmed, maxChars);
  }
  return null;
}

/** Reads the latest completed assistant reply for `threadRef` from loaded detail state. */
export function readLatestAssistantConclusion(
  threadRef: ScopedThreadRef,
  maxChars = MAX_CONCLUSION_CHARS,
): string | null {
  const items = appAtomRegistry.get(
    environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef),
  );
  return extractLatestAssistantConclusion(items, maxChars);
}

/** Concisely trims long text on a natural word/line boundary for cross-thread forwarding. */
export function truncateCrossThreadText(text: string, maxChars = MAX_CONCLUSION_CHARS): string {
  const normalized = text.trim();
  const points = Array.from(normalized);
  return points.length > maxChars ? truncatePoints(points, maxChars) : normalized;
}

function truncatePoints(points: readonly string[], maxChars: number) {
  const end = graphemeCutIndex(points, maxChars);
  const prefix = points.slice(0, end);
  const lastBreak = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf(" "));
  const cut = lastBreak > Math.floor(maxChars * 0.6) ? prefix.slice(0, lastBreak) : prefix;
  return `${cut.join("").trimEnd()}…`;
}

const COMPACT_ENGINE_LABELS: Readonly<Record<string, string>> = {
  claudeagent: "Claude",
  "claude code": "Claude",
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "gemini cli": "Gemini",
  cursor: "Cursor",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  grok: "Grok",
};

/** Resolves a concise 1-word engine micro-badge (e.g. `Claude`, `Codex`, `Gemini`) for a thread shell. */
export function resolveThreadEngineBadge(
  thread: Pick<EnvironmentThreadShell, "runtime" | "modelSelection"> | null | undefined,
): string | null {
  if (!thread) return null;
  const instanceBase = thread.modelSelection?.instanceId?.split(":")[0]?.trim() || null;
  const raw = thread.runtime?.providerName?.trim() || instanceBase;
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  const compact = COMPACT_ENGINE_LABELS[normalized];
  if (compact) return compact;
  const known = PROVIDER_DISPLAY_NAMES[raw as ProviderDriverKind];
  if (known) {
    const compactKnown = COMPACT_ENGINE_LABELS[known.toLowerCase()];
    return compactKnown ?? known;
  }
  return formatProviderDriverKindLabel(raw as ProviderDriverKind);
}

export interface CrossThreadMessagePayload {
  readonly text: string;
  readonly context: OrchestrationMessageContext;
}

/**
 * Builds the text + structured context payload for sending a message from `sourceRef`
 * into another thread, always embedding the source thread's context chip.
 */
export function buildCrossThreadMessagePayload(input: {
  readonly sourceRef: ScopedThreadRef;
  readonly sourceTitle: string;
  readonly bodyText: string;
  readonly responseContext?: ResponseContextRecord | null | undefined;
}): CrossThreadMessagePayload {
  const sourceRecord = threadContextRecord(input.sourceRef, input.sourceTitle.trim() || "Session");
  const trimmedBody = withReplyReference(input.bodyText.trim(), input.responseContext ?? null);
  const text = ensureInlineContextReferences(trimmedBody, [
    threadContextReference(sourceRecord),
  ]).trim();
  const records: ComposerContextRecord[] = [
    sourceRecord,
    ...(input.responseContext ? [input.responseContext] : []),
  ];
  return {
    text,
    context: {
      version: 1,
      records,
    },
  };
}

/**
 * Inserts a source thread context chip (and optional summary/excerpt body) into a target
 * thread's composer draft so the user can review and edit before sending.
 */
export function insertIntoThreadComposer(input: {
  readonly targetRef: ScopedThreadRef;
  readonly sourceRef: ScopedThreadRef;
  readonly sourceTitle: string;
  readonly bodyText?: string | null | undefined;
  readonly responseContext?: ResponseContextRecord | null | undefined;
}): void {
  const store = useComposerDraftStore.getState();
  const record = threadContextRecord(input.sourceRef, input.sourceTitle.trim() || "Session");
  const trimmedBody = input.bodyText?.trim() ?? "";

  // Append text first when present so `addThreadContexts` preserves it while ensuring the inline chip.
  if (trimmedBody.length > 0) {
    const existingPrompt = store.getComposerDraft(input.targetRef)?.prompt ?? "";
    const nextPrompt =
      existingPrompt.trim().length > 0
        ? `${existingPrompt.trimEnd()}\n\n${trimmedBody}`
        : trimmedBody;
    store.setPrompt(input.targetRef, nextPrompt);
  }
  store.addThreadContexts(input.targetRef, [record], { insertAtCaret: false });
  if (input.responseContext) {
    store.setReplyTo(input.targetRef, input.responseContext);
  }
}

export function buildCrossThreadStartTurnInput(input: {
  readonly target: Pick<
    EnvironmentThreadShell,
    | "environmentId"
    | "id"
    | "projectId"
    | "worktreePath"
    | "runtimeMode"
    | "interactionMode"
    | "attachedParentThreadId"
  >;
  readonly sourceRef: ScopedThreadRef;
  readonly sourceTitle: string;
  readonly bodyText: string;
  readonly sourceParentId?: ThreadId | null | undefined;
  readonly responseContext?: ResponseContextRecord | null | undefined;
}): CrossThreadDispatch {
  const { target, sourceRef } = input;
  if (target.environmentId !== sourceRef.environmentId) {
    throw new Error("Cross-thread sends require a shared environment.");
  }
  const payload = buildCrossThreadMessagePayload(input);
  return {
    commandId: CommandId.make(randomUUID()),
    threadId: target.id,
    senderThreadId: sourceRef.threadId,
    expectedProjectId: target.projectId,
    ...dispatchTargetSnapshot(target, {
      id: sourceRef.threadId,
      attachedParentThreadId: input.sourceParentId,
    }),
    message: {
      messageId: newMessageId(),
      role: "user",
      text: payload.text,
      attachments: [],
      context: payload.context,
    },
    runtimeMode: target.runtimeMode,
    interactionMode: target.interactionMode,
    createdAt: new Date().toISOString(),
    dispatchMode: "auto",
  };
}
