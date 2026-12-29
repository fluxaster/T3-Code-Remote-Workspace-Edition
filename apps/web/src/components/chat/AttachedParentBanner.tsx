import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react";
import { resolveThreadActivityStatus } from "@t3tools/client-runtime/state/thread-status";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  ArrowUpRightIcon,
  AtSignIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  CornerUpLeftIcon,
  FileInputIcon,
  PanelRightIcon,
  PlusIcon,
  SendHorizontalIcon,
} from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, memo, useRef, useState } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  buildCrossThreadStartTurnInput,
  insertIntoThreadComposer,
  readLatestAssistantConclusion,
  resolveThreadEngineBadge,
} from "~/lib/crossThreadCommunication";
import {
  type AttachedChildStatus,
  directAttachedChildren,
  MAX_ATTACHED_PARENT_DEPTH,
  resolveAttachedChildStatus,
  rollupAttachedChildrenStatus,
  selectAttachedChildThreads,
} from "@t3tools/client-runtime/state/attached-threads";
export {
  resolveAttachedChildStatus,
  rollupAttachedChildrenStatus,
  selectAttachedChildThreads,
} from "@t3tools/client-runtime/state/attached-threads";
import { attachedShellIndexAtom } from "./attachedShellIndex";
import { useAttachedParent } from "./useAttachedParent";
import { openThreadInPanelOnly, releaseDraftParentTab } from "~/lib/sideChatPane";
import { useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { textDirection } from "~/textDirection";

import { directSendRestriction, useCrossThreadSend } from "./useCrossThreadSend";
import { Badge } from "../ui/badge";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Safe accessor for draft sessions carrying optional `attachedParentThreadId`. */
export function readDraftAttachedParentThreadId(
  draft: { readonly attachedParentThreadId?: ThreadId | null } | null | undefined,
): ThreadId | null {
  return draft?.attachedParentThreadId ?? null;
}

/** Resolves the effective attached parent thread id for either a server thread or an unsent draft. */
export function resolveAttachedParentThreadId(input: {
  readonly currentThreadId: ThreadId | null;
  readonly isServerThread: boolean;
  readonly serverAttachedParentThreadId?: ThreadId | null;
  readonly draftAttachedParentThreadId?: ThreadId | null;
}): ThreadId | null {
  const candidate = input.isServerThread
    ? (input.serverAttachedParentThreadId ?? null)
    : (input.draftAttachedParentThreadId ?? null);
  if (candidate === null || candidate === input.currentThreadId) {
    return null;
  }
  return candidate;
}

const EMPTY_ATTACHED_CHILDREN: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
const EMPTY_ATTACHED_CHILDREN_ATOM = Atom.make(EMPTY_ATTACHED_CHILDREN);
const ZERO_ATTACHED_DEPTH_ATOM = Atom.make(0);

const attachedThreadDepthAtomFamily = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  return Atom.make(
    (get) =>
      get(attachedShellIndexAtom).depthByKey.get(
        scopedThreadKey(scopeThreadRef(environmentId, threadId)),
      ) ?? 0,
  ).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`web-attached-depth:${key}`));
});

function useAttachedThreadDepth(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
  enabled: boolean,
): number {
  return useAtomValue(
    enabled && environmentId !== null && threadId !== null
      ? attachedThreadDepthAtomFamily(JSON.stringify([environmentId, threadId]))
      : ZERO_ATTACHED_DEPTH_ATOM,
  );
}

const attachedChildrenAtomFamily = Atom.family((key: string) => {
  const [environmentId, parentThreadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  let previous: ReadonlyArray<EnvironmentThreadShell> = EMPTY_ATTACHED_CHILDREN;
  return Atom.make((get) => {
    const next = selectAttachedChildThreads({
      threads: directAttachedChildren(
        get(attachedShellIndexAtom),
        scopeThreadRef(environmentId, parentThreadId),
      ),
      environmentId,
      parentThreadId,
    });
    if (arrayElementsEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`web-attached-children:${key}`));
});

function useAttachedChildThreads(
  environmentId: EnvironmentId | null,
  parentThreadId: ThreadId | null,
  enabled: boolean,
): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled && environmentId !== null && parentThreadId !== null
      ? attachedChildrenAtomFamily(JSON.stringify([environmentId, parentThreadId]))
      : EMPTY_ATTACHED_CHILDREN_ATOM,
  );
}

export function AttachedStatusDot({ status }: { readonly status: AttachedChildStatus }) {
  switch (status) {
    case "waiting":
      return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />;
    case "running":
      return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-primary" />;
    case "error":
      return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-destructive" />;
    case "unread":
      return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-info" />;
    default:
      return (
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
        />
      );
  }
}

export interface AttachedParentBannerProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly draftId?: DraftId | null;
  readonly attachedParentThreadId: ThreadId | null;
  readonly canOperateThread?: boolean;
  readonly onOpenParent: (parentThreadId: ThreadId) => void | Promise<void>;
}

/**
 * Bidirectional collaboration bar rendered directly under ChatHeader when the current
 * session (or unsent draft) is attached to a parent session:
 * - Left: parent live status dot + clickable parent title
 * - Right: Split view, Report to parent (insert draft or direct send), and Unnest
 */
export const AttachedParentBanner = memo(function AttachedParentBanner({
  environmentId,
  threadId,
  isServerThread,
  draftId = null,
  attachedParentThreadId,
  canOperateThread = true,
  onOpenParent,
}: AttachedParentBannerProps) {
  const gt = useGT();
  const messages = useMessages();
  const [unnesting, setUnnesting] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const report = useCrossThreadSend(
    attachedParentThreadId && isServerThread
      ? {
          environmentId,
          sourceThreadId: threadId,
          targetThreadId: attachedParentThreadId,
          form: "report",
        }
      : null,
  );
  const { text: reportNote, sending: sendingReport } = report;
  const setAttachedParent = useOrchestrationCommand(threadEnvironment.setAttachedParent, {
    reportFailure: false,
  });

  const currentRef = scopeThreadRef(environmentId, threadId);
  const currentShell = useQuietThreadShell(isServerThread ? currentRef : null);
  const parentRef =
    attachedParentThreadId === null ? null : scopeThreadRef(environmentId, attachedParentThreadId);
  const parent = useAttachedParent(parentRef);
  const parentShell = parent.kind === "live" ? parent.shell : null;

  if (
    attachedParentThreadId === null ||
    parentRef === null ||
    (currentShell && parentShell && currentShell.projectId !== parentShell.projectId)
  ) {
    return null;
  }

  const parentTitle = parent.kind === "live" ? parent.shell.title : parent.title;
  const parentArchived = parent.kind === "archived";
  const parentStatus = parentShell ? resolveAttachedChildStatus(parentShell) : "idle";
  const reportRestriction = directSendRestriction(
    currentShell,
    parentShell,
    messages,
    report.pending,
  );
  const currentTitle = currentShell?.title.trim() || gt`Nested session`;
  const latestConclusion =
    reportOpen && isServerThread ? readLatestAssistantConclusion(currentRef) : null;

  const handleOpenSplitView = () => {
    if (!isServerThread) {
      const session = draftId ? useComposerDraftStore.getState().getDraftSession(draftId) : null;
      if (
        session?.threadId !== threadId ||
        session.environmentId !== environmentId ||
        session.attachedParentThreadId !== attachedParentThreadId ||
        session.promotedTo != null
      ) {
        toastManager.add({ type: "info", title: gt`Send the first message to use split view.` });
        return;
      }
    }
    if (!openThreadInPanelOnly({ threadRef: parentRef, panelRef: currentRef })) {
      toastManager.add({ type: "info", title: gt`Split view is unavailable in this window.` });
    }
  };

  const handleInsertIntoParentComposer = () => {
    if (!parentShell || !canOperateThread) return;
    const conclusion = readLatestAssistantConclusion(currentRef);
    const trimmedNote = reportNote.trim();
    const bodyText =
      trimmedNote.length > 0 && conclusion
        ? `${trimmedNote}\n\n${conclusion}`
        : trimmedNote.length > 0
          ? trimmedNote
          : conclusion;
    insertIntoThreadComposer({
      targetRef: parentRef,
      sourceRef: currentRef,
      sourceTitle: currentTitle,
      bodyText,
    });
    setReportOpen(false);
    report.edit("");
    toastManager.add({
      type: "success",
      title: gt`Inserted into parent composer`,
      actionProps: {
        children: gt`Go to parent →`,
        onClick: () => onOpenParent(attachedParentThreadId),
      },
    });
  };

  const handleSendToParent = async () => {
    if (
      sendingReport ||
      !canOperateThread ||
      parentArchived ||
      !parentShell ||
      !currentShell ||
      reportRestriction
    )
      return;
    const bodyText = reportNote.trim() || readLatestAssistantConclusion(currentRef) || "";
    if (!bodyText && !report.retry) return;
    const receipt = await report.submit(
      () =>
        buildCrossThreadStartTurnInput({
          target: parentShell,
          source: currentShell,
          sourceRef: currentRef,
          sourceParentId: attachedParentThreadId,
          sourceTitle: currentTitle,
          bodyText,
        }),
      gt`Could not send to parent session`,
    );
    if (!receipt) return;
    if (receipt.cleared) setReportOpen(false);
    toastManager.add({
      type: "success",
      title: report.confirmation(receipt, parentShell.title, gt`Sent to parent session`),
      actionProps: {
        children: gt`Go to parent →`,
        onClick: () => onOpenParent(attachedParentThreadId),
      },
    });
  };

  const handleReportInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSendToParent();
    }
  };

  const handleUnnest = async () => {
    if (unnesting) return;
    if (!isServerThread) {
      if (!draftId) return;
      const session = useComposerDraftStore.getState().getDraftSession(draftId);
      if (
        session?.threadId !== threadId ||
        session.environmentId !== environmentId ||
        session.promotedTo
      )
        return;
      releaseDraftParentTab(currentRef, attachedParentThreadId);
      useComposerDraftStore
        .getState()
        .setDraftThreadContext(draftId, { attachedParentThreadId: null });
      return;
    }
    if (!canOperateThread) return;
    setUnnesting(true);
    const result = await setAttachedParent({
      environmentId,
      input: { threadId, parentThreadId: null },
    }).finally(() => {
      setUnnesting(false);
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not unnest session`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Moved session to top level`,
    });
  };

  const canSendDirectReport =
    !reportRestriction &&
    canOperateThread &&
    !parentArchived &&
    (report.retry ||
      reportNote.trim().length > 0 ||
      (latestConclusion !== null && latestConclusion.length > 0));

  return (
    <div
      data-attached-parent-banner=""
      className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-muted/25 px-4 py-1.5 text-xs text-muted-foreground sm:px-5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <CornerDownRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground/75"
        />
        <span className="shrink-0">
          <T>Parent</T>
        </span>
        {parentShell !== null ? <AttachedStatusDot status={parentStatus} /> : null}
        {parentShell !== null && (
          <span className="shrink-0 text-2xs">
            {threadRelationshipStatusLabel(resolveThreadActivityStatus(parentShell), messages)}
          </span>
        )}
        {parentTitle !== null ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                onClick={() => onOpenParent(attachedParentThreadId)}
                disabled={parent.kind !== "live"}
                className="inline-flex min-w-0 max-w-[min(28rem,48vw)] cursor-pointer items-center gap-1.5 rounded-sm font-medium text-foreground/85 transition-colors hover:text-foreground hover:underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
            label={<div dir={textDirection(parentTitle)}>{parentTitle}</div>}
          >
            <bdi className="truncate" dir={textDirection(parentTitle)}>
              {parentTitle}
            </bdi>
          </SharedTooltipTrigger>
        ) : (
          <span className="truncate italic text-muted-foreground/80">
            {parent.kind === "loading"
              ? gt`Loading parent session…`
              : gt`Parent session unavailable`}
          </span>
        )}
        {parentArchived ? (
          <Badge variant="secondary" size="sm" className="shrink-0">
            <T>Archived</T>
          </Badge>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {parentShell !== null ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                data-attached-parent-split=""
                aria-label={gt`Split view with parent session`}
                onClick={handleOpenSplitView}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
            label={gt`Open parent in split view`}
          >
            <PanelRightIcon aria-hidden="true" className="size-3.5" />
            <span className="hidden sm:inline">
              <T>Split view</T>
            </span>
          </SharedTooltipTrigger>
        ) : null}

        {isServerThread && parentShell !== null && canOperateThread ? (
          <Popover open={reportOpen} onOpenChange={setReportOpen}>
            <SharedTooltipTrigger
              render={
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      data-attached-report-trigger=""
                      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background/70 px-2 text-xs font-normal text-foreground/85 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent"
                    />
                  }
                />
              }
              label={gt`Report findings or send a message to the parent session`}
            >
              <CornerUpLeftIcon aria-hidden="true" className="size-3" />
              <span>
                <T>Report to parent</T>
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground/80" />
            </SharedTooltipTrigger>

            <PopoverPopup
              align="end"
              side="bottom"
              sideOffset={6}
              padding="none"
              className="w-[min(22rem,calc(100vw-2rem))] overflow-hidden"
            >
              <div className="flex flex-col" data-attached-report-popover="">
                <div className="p-1.5">
                  <button
                    type="button"
                    data-attached-report-insert=""
                    disabled={report.sending || report.retry}
                    onClick={handleInsertIntoParentComposer}
                    className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
                  >
                    <FileInputIcon
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-primary"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-foreground">
                        <T>Insert into parent composer</T>
                      </div>
                      <p className="mt-0.5 text-2xs text-muted-foreground">
                        {latestConclusion ? (
                          <T>Adds session reference &amp; latest reply summary for review</T>
                        ) : (
                          <T>Adds session reference to parent composer for review</T>
                        )}
                      </p>
                    </div>
                  </button>
                </div>

                {canOperateThread ? (
                  <div className="border-t border-border/60 bg-muted/20 p-2.5">
                    <div className="mb-1.5 text-2xs font-medium text-muted-foreground">
                      <T>Or send directly to parent</T>
                    </div>
                    {report.notice}
                    {reportRestriction && (
                      <p className="mb-1 text-xs text-warning">{reportRestriction}</p>
                    )}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={reportNote}
                        onChange={(event) => report.edit(event.target.value)}
                        onKeyDown={handleReportInputKeyDown}
                        disabled={report.retry}
                        placeholder={
                          latestConclusion
                            ? gt`Optional note (or send latest summary)…`
                            : gt`Message parent session…`
                        }
                        aria-label={gt`Note for parent session`}
                        className="h-7 min-w-0 flex-1 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:outline-hidden"
                      />
                      <button
                        type="button"
                        data-attached-report-send=""
                        disabled={sendingReport || !canSendDirectReport}
                        onClick={() => void handleSendToParent()}
                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
                      >
                        {sendingReport ? (
                          <Spinner size="xs" />
                        ) : (
                          <SendHorizontalIcon aria-hidden="true" className="size-3" />
                        )}
                        <span>{report.retry ? gt`Retry` : <T>Send</T>}</span>
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            </PopoverPopup>
          </Popover>
        ) : null}

        {(!isServerThread && draftId !== null) || (isServerThread && canOperateThread) ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                disabled={unnesting}
                onClick={() => void handleUnnest()}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55"
              />
            }
            label={gt`Promote to independent top-level session`}
          >
            {unnesting ? (
              <Spinner size="xs" />
            ) : (
              <ArrowUpRightIcon aria-hidden="true" className="size-3" />
            )}
            <span>
              <T>Unnest</T>
            </span>
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </div>
  );
});

export interface AttachedChildrenHeaderControlProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
  readonly canOperateThread?: boolean;
  readonly canCreateAttachedChild: boolean;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onCreateAttachedChild?: (() => void) | undefined;
}

/**
 * Compact ChatHeader control deck for parent sessions:
 * - When `N > 0` attached children exist: renders `N nested ▾` quick-switcher & dispatcher
 *   with engine micro-badges, cite-in-composer, split-pane open, inline quick message, and `+ New`.
 * - When `0` attached children exist: renders a quiet `+ New attached session` action button.
 */
export const AttachedChildrenHeaderControl = memo(function AttachedChildrenHeaderControl(
  props: AttachedChildrenHeaderControlProps,
) {
  return (
    <AttachedChildrenControl
      key={JSON.stringify([props.environmentId, props.threadId])}
      {...props}
    />
  );
});

function AttachedChildrenControl({
  environmentId,
  threadId,
  isServerThread,
  canOperateThread = true,
  canCreateAttachedChild,
  onOpenThread,
  onCreateAttachedChild,
}: AttachedChildrenHeaderControlProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [messagingChildId, setMessagingChildId] = useState<ThreadId | null>(null);
  const childSend = useCrossThreadSend(
    messagingChildId
      ? {
          environmentId,
          sourceThreadId: threadId,
          targetThreadId: messagingChildId,
          form: "child",
        }
      : null,
  );
  const messageInputRef = useRef<HTMLInputElement>(null);
  const children = useAttachedChildThreads(environmentId, threadId, isServerThread);
  const threadDepth = useAttachedThreadDepth(environmentId, threadId, isServerThread);
  const effectiveCanCreateAttachedChild =
    canCreateAttachedChild && threadDepth < MAX_ATTACHED_PARENT_DEPTH;
  const parentRef = scopeThreadRef(environmentId, threadId);
  const parentShell = useQuietThreadShell(isServerThread ? parentRef : null);
  const messages = useMessages();

  if (!isServerThread) {
    return null;
  }

  if (children.length === 0) {
    if (!effectiveCanCreateAttachedChild || !onCreateAttachedChild) {
      return null;
    }
    return (
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt`New attached session`}
            data-attached-children-add=""
            onClick={onCreateAttachedChild}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]"
          />
        }
        label={gt`New attached session (includes parent context)`}
      >
        <CornerDownRightIcon aria-hidden="true" className="size-3.5" />
        <PlusIcon aria-hidden="true" className="size-3 -ms-0.5" />
      </SharedTooltipTrigger>
    );
  }

  const rollupStatus = rollupAttachedChildrenStatus(children);
  const parentTitle = parentShell?.title.trim() || gt`Parent session`;

  const handleCiteChild = (child: EnvironmentThreadShell) => {
    const childRef = scopeThreadRef(child.environmentId, child.id);
    const childTitle = child.title.trim() || gt`Untitled session`;
    useComposerDraftStore
      .getState()
      .addThreadContexts(parentRef, [threadContextRecord(childRef, childTitle)], {
        insertAtCaret: false,
      });
    toastManager.add({
      type: "success",
      title: gt`Cited "${{ title: childTitle }}" in composer`,
    });
  };

  const handleOpenChildInSplitPane = (child: EnvironmentThreadShell) => {
    if (
      openThreadInPanelOnly({
        threadRef: scopeThreadRef(child.environmentId, child.id),
        panelRef: parentRef,
      })
    )
      setOpen(false);
    else toastManager.add({ type: "info", title: gt`Split view is unavailable in this window.` });
  };

  const handleToggleMessageChild = (childId: ThreadId) => {
    setMessagingChildId(messagingChildId === childId ? null : childId);
    requestAnimationFrame(() => messageInputRef.current?.focus());
  };

  const handleSendToChild = async (child: EnvironmentThreadShell) => {
    const bodyText = childSend.text.trim();
    if (
      !canOperateThread ||
      !parentShell ||
      childSend.sending ||
      child.id !== messagingChildId ||
      (!bodyText && !childSend.retry)
    )
      return;
    const childTitle = child.title.trim() || gt`Untitled session`;
    const receipt = await childSend.submit(
      () =>
        buildCrossThreadStartTurnInput({
          target: child,
          source: parentShell,
          sourceRef: parentRef,
          sourceTitle: parentTitle,
          bodyText,
        }),
      gt`Could not send message to nested session`,
    );
    if (!receipt) return;
    if (receipt.cleared) setMessagingChildId((current) => (current === child.id ? null : current));
    toastManager.add({
      type: "success",
      title: childSend.confirmation(receipt, childTitle, gt`Sent to "${{ title: childTitle }}"`),
      actionProps: {
        children: gt`Open →`,
        onClick: () => onOpenThread(child.id),
      },
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setMessagingChildId(null);
      }}
    >
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                data-attached-children-trigger=""
                aria-label={gt`${{ count: children.length }} nested sessions`}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2 text-xs font-normal text-foreground/80 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-accent data-popup-open:text-foreground [-webkit-app-region:no-drag]"
              />
            }
          />
        }
        label={gt`Manage & message nested sessions`}
      >
        {rollupStatus !== "idle" ? (
          <AttachedStatusDot status={rollupStatus} />
        ) : (
          <CornerDownRightIcon aria-hidden="true" className="size-3 text-muted-foreground" />
        )}
        <span className="tabular-nums">
          <T>
            <Var>{children.length}</Var> nested
          </T>
        </span>
        <ChevronDownIcon aria-hidden="true" className="size-3 text-muted-foreground/80" />
      </SharedTooltipTrigger>

      <PopoverPopup
        align="end"
        side="bottom"
        sideOffset={6}
        padding="none"
        className="w-[min(23rem,calc(100vw-2rem))] overflow-hidden"
      >
        <div className="flex flex-col" data-attached-children-menu="">
          <div className="px-3 pt-2 pb-1 text-2xs font-medium text-muted-foreground">
            <T>Attached sessions</T>
          </div>
          <div className="max-h-72 overflow-y-auto px-1 pb-1" role="menu">
            {children.map((child) => {
              const status = resolveAttachedChildStatus(child);
              const restriction = directSendRestriction(
                parentShell,
                child,
                messages,
                messagingChildId === child.id ? childSend.pending : undefined,
              );
              const title = child.title.trim() || gt`Untitled session`;
              const engineBadge = resolveThreadEngineBadge(child);
              const isMessaging = messagingChildId === child.id;
              const isSending = isMessaging && childSend.sending;
              return (
                <div
                  key={child.id}
                  data-attached-child-row={child.id}
                  className="group/child-row rounded-lg transition-colors hover:bg-accent/60 focus-within:bg-accent/60"
                >
                  <div className="flex items-center gap-1 px-2 py-1.5">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpen(false);
                        onOpenThread(child.id);
                      }}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left text-sm text-foreground/90 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <AttachedStatusDot status={status} />
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {threadRelationshipStatusLabel(
                          resolveThreadActivityStatus(child),
                          messages,
                        )}
                      </span>
                      <bdi className="min-w-0 flex-1 truncate" dir={textDirection(title)}>
                        {title}
                      </bdi>
                      {engineBadge ? (
                        <span className="shrink-0 rounded-full bg-muted/80 px-1.5 py-0.5 text-3xs leading-none font-medium text-muted-foreground">
                          {engineBadge}
                        </span>
                      ) : null}
                      {child.archivedAt !== null ? (
                        <Badge variant="secondary" size="sm" className="shrink-0">
                          <T>Archived</T>
                        </Badge>
                      ) : null}
                    </button>

                    <div
                      className={
                        isMessaging
                          ? "flex shrink-0 items-center gap-0.5 opacity-100"
                          : "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/child-row:opacity-100 group-focus-within/child-row:opacity-100"
                      }
                    >
                      <SharedTooltipTrigger
                        render={
                          <button
                            type="button"
                            data-attached-child-cite={child.id}
                            aria-label={gt`Cite ${{ title }} in composer`}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleCiteChild(child);
                            }}
                            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          />
                        }
                        label={gt`Cite in composer`}
                      >
                        <AtSignIcon aria-hidden="true" className="size-3.5" />
                      </SharedTooltipTrigger>

                      <SharedTooltipTrigger
                        render={
                          <button
                            type="button"
                            data-attached-child-split={child.id}
                            aria-label={gt`Open ${{ title }} in split pane`}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleOpenChildInSplitPane(child);
                            }}
                            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          />
                        }
                        label={gt`Open in split pane`}
                      >
                        <PanelRightIcon aria-hidden="true" className="size-3.5" />
                      </SharedTooltipTrigger>

                      {canOperateThread && child.archivedAt === null ? (
                        <SharedTooltipTrigger
                          render={
                            <button
                              type="button"
                              data-attached-child-message={child.id}
                              aria-label={gt`Message ${{ title }}`}
                              aria-expanded={isMessaging}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleToggleMessageChild(child.id);
                              }}
                              className={
                                isMessaging
                                  ? "inline-flex size-6 cursor-pointer items-center justify-center rounded-md bg-background text-primary transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  : "inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              }
                            />
                          }
                          label={gt`Message child`}
                        >
                          <SendHorizontalIcon aria-hidden="true" className="size-3.5" />
                        </SharedTooltipTrigger>
                      ) : null}
                    </div>
                  </div>

                  {isMessaging ? childSend.notice : null}
                  {isMessaging && restriction && (
                    <p className="px-2 pb-1 text-xs text-warning">{restriction}</p>
                  )}
                  {isMessaging ? (
                    <div className="flex items-center gap-1.5 px-2 pb-2">
                      <input
                        ref={messageInputRef}
                        type="text"
                        value={childSend.text}
                        onChange={(event) => childSend.edit(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                          if (event.key === "Enter" && !event.shiftKey) {
                            event.preventDefault();
                            void handleSendToChild(child);
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            setMessagingChildId(null);
                          }
                        }}
                        disabled={childSend.retry}
                        placeholder={gt`Send instruction to ${{ title }}…`}
                        aria-label={gt`Message for ${{ title }}`}
                        className="h-7 min-w-0 flex-1 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:outline-hidden"
                      />
                      <button
                        type="button"
                        disabled={
                          Boolean(restriction) ||
                          isSending ||
                          (!childSend.retry && childSend.text.trim().length === 0)
                        }
                        onClick={() => void handleSendToChild(child)}
                        aria-label={childSend.retry ? gt`Retry` : gt`Send message`}
                        className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
                      >
                        {isSending ? (
                          <Spinner size="xs" />
                        ) : (
                          <SendHorizontalIcon aria-hidden="true" className="size-3.5" />
                        )}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          {effectiveCanCreateAttachedChild && onCreateAttachedChild ? (
            <div className="border-t border-border/60 p-1">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onCreateAttachedChild();
                }}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-foreground/90 transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <PlusIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  <span className="truncate">
                    <T>New attached session</T>
                  </span>
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  <T>With parent context</T>
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
