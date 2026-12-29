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
import { crossThreadForwardBlock } from "@t3tools/client-runtime/state/cross-thread-targets";
import {
  relatedThreadKind,
  threadParentKeys,
} from "@t3tools/client-runtime/state/thread-relationships";
import { extractLatestAssistantConclusion } from "@t3tools/client-runtime/state/cross-thread-targets";
export {
  CROSS_THREAD_REPLY_SUMMARY_LIMIT,
  extractLatestAssistantConclusion,
  resolveCrossThreadReplyBody,
  truncateCrossThreadText,
} from "@t3tools/client-runtime/state/cross-thread-targets";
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

/** Use the same family as the destination picker, falling back to known links for unloaded senders. */
export function classifyCrossThreadSender(input: {
  readonly current?: EnvironmentThreadShell | null;
  readonly sender?: EnvironmentThreadShell | null;
  readonly currentThreadId: ThreadId | null | undefined;
  readonly currentAttachedParentThreadId: ThreadId | null | undefined;
  readonly senderThreadId: ThreadId | null | undefined;
  readonly senderAttachedParentThreadId: ThreadId | null | undefined;
  readonly isLinkedEnvironment?: boolean | undefined;
}): CrossThreadSenderRelation | null {
  if (!input.senderThreadId && !input.isLinkedEnvironment) {
    return null;
  }
  if (input.current && input.sender) {
    const relation = relatedThreadKind(
      { environmentId: input.current.environmentId, threadId: input.current.id },
      threadParentKeys(input.current),
      input.sender,
    );
    return relation === "sibling" || relation === null ? "peer" : relation;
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

export function readLatestAssistantConclusion(
  threadRef: ScopedThreadRef,
  maxChars?: number,
): string | null {
  return extractLatestAssistantConclusion(
    appAtomRegistry.get(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef)),
    maxChars,
  );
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
  readonly source: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "runtimeMode" | "interactionMode"
  >;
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
  if (
    input.source.id !== sourceRef.threadId ||
    input.source.environmentId !== sourceRef.environmentId
  ) {
    throw new Error("Cross-thread delivery scope mismatch.");
  }
  const block = crossThreadForwardBlock(input.source, target);
  if (block) throw new Error(block);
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
