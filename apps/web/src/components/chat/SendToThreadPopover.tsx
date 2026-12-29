import {
  canReceiveCrossThreadMessage,
  targetProjectLabel,
} from "@t3tools/client-runtime/state/cross-thread-targets";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { resolveThreadActivityStatus } from "@t3tools/client-runtime/state/thread-status";
import { useEnvironmentLabel, useEnvironmentConnected } from "../../state/environments";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef, ThreadId, TurnItemId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CornerDownRightIcon,
  FileInputIcon,
  ForwardIcon,
  PlusIcon,
  SearchIcon,
  SendHorizontalIcon,
} from "lucide-react";
import { memo, useRef, useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { captureAssistantMessageOpening } from "~/lib/assistantTextSelection";
import { responseContextRecord } from "~/lib/composerContextRecords";
import {
  buildCrossThreadStartTurnInput,
  CROSS_THREAD_REPLY_SUMMARY_LIMIT,
  insertIntoThreadComposer,
  resolveCrossThreadReplyBody,
  resolveThreadEngineBadge,
  selectCrossThreadTargetGroups,
} from "~/lib/crossThreadCommunication";
import { getAttachedThreadDepth, MAX_ATTACHED_PARENT_DEPTH } from "../Sidebar.logic";
import {
  readResponseSubagents,
  readThreadShell,
  useProjects,
  useDestinationThreadShells,
  useQuietThreadShell,
  useQuietThreadShellSelector,
} from "~/state/entities";
import { directSendRestriction, useCrossThreadSend } from "./useCrossThreadSend";
import { textDirection } from "~/textDirection";
import type { ChatMessage } from "~/types";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { AttachedStatusDot } from "./AttachedParentBanner";
import { resolveAttachedChildStatus } from "@t3tools/client-runtime/state/attached-threads";
import type { TimelineRowSharedState } from "./timelineRowContext";

type DeliveryMode = "insert" | "send";

const selectHasAttachedParent = (shell: EnvironmentThreadShell | null) =>
  shell?.attachedParentThreadId != null;

export interface SendToThreadPopoverProps {
  readonly threadRef: ScopedThreadRef;
  readonly message: ChatMessage;
  readonly itemId?: TurnItemId | undefined;
  readonly canOperateThread: boolean;
  readonly onOpenThread: TimelineRowSharedState["onOpenThread"];
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}

/**
 * Compact assistant-message action popover that forwards a reply (with source thread context)
 * to the parent session, any nested child session, a brand-new attached session, or any other
 * recent session — either into its composer for review or sent immediately.
 */
export const SendToThreadPopover = memo(function SendToThreadPopover({
  threadRef,
  message,
  itemId,
  canOperateThread,
  onOpenThread,
  onOpenChange,
}: SendToThreadPopoverProps) {
  const gt = useGT();
  const [open, setOpen] = useState<object | null>(null);
  const opening = useRef<object | null>(null);
  const hasAttachedParent = useQuietThreadShellSelector(threadRef, selectHasAttachedParent);

  const handleOpenChange = (nextOpen: boolean) => {
    const generation = nextOpen ? {} : null;
    opening.current = generation;
    setOpen(generation);
    onOpenChange?.(nextOpen);
  };

  const tooltipLabel = hasAttachedParent
    ? gt`Send to parent or another session`
    : gt`Send to another session`;

  return (
    <Popover open={open !== null} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                data-send-to-thread-trigger=""
                aria-label={tooltipLabel}
              />
            }
          />
        }
        label={tooltipLabel}
      >
        <ForwardIcon className="size-3" />
      </SharedTooltipTrigger>

      {open ? (
        <PopoverPopup
          align="start"
          side="top"
          sideOffset={6}
          padding="none"
          className="w-[min(21rem,calc(100vw-2rem))] overflow-hidden"
        >
          <SendToThreadPopoverContent
            threadRef={threadRef}
            message={message}
            itemId={itemId}
            canOperateThread={canOperateThread}
            onOpenThread={onOpenThread}
            onClose={() => {
              if (opening.current === open) handleOpenChange(false);
            }}
          />
        </PopoverPopup>
      ) : null}
    </Popover>
  );
});

function SendToThreadPopoverContent({
  threadRef,
  message,
  itemId,
  canOperateThread,
  onOpenThread,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly message: ChatMessage;
  readonly itemId?: TurnItemId | undefined;
  readonly canOperateThread: boolean;
  readonly onOpenThread: TimelineRowSharedState["onOpenThread"];
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<DeliveryMode>("insert");
  const [includeFullText, setIncludeFullText] = useState(false);
  const [sendingTargetId, setSendingTargetId] = useState<ThreadId | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const currentShell = useQuietThreadShell(threadRef);
  const allShells = useDestinationThreadShells(true);
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const groups = selectCrossThreadTargetGroups({
    threads: allShells,
    projects,
    currentProjectId: currentShell?.projectId,
    environmentId: threadRef.environmentId,
    currentThreadId: threadRef.threadId,
    currentAttachedParentThreadId: currentShell?.attachedParentThreadId ?? null,
    query,
  });

  const currentTitle = currentShell?.title.trim() || gt`Session`;
  const canCreateAttachedChild =
    currentShell !== null &&
    currentShell.lineage.relationshipToParent !== "subagent" &&
    currentShell.lineage.sideChat !== true &&
    getAttachedThreadDepth(allShells, currentShell.id, currentShell.environmentId) <
      MAX_ATTACHED_PARENT_DEPTH;

  const buildReplyContext = () => {
    if (!itemId) return null;
    const opening = captureAssistantMessageOpening(null, message.text);
    if (!opening) return null;
    return responseContextRecord({
      citation: { version: 1, ...threadRef, messageId: message.id, ...opening },
      itemId,
      subagents: readResponseSubagents(threadRef, itemId),
    });
  };

  const replyResolution = resolveCrossThreadReplyBody(message.text, {
    attachments: message.attachments,
    artifacts: message.artifacts,
    includeFullText,
  });
  const replyBody = replyResolution.bodyText;
  const exceedsSummaryLimit = replyResolution.fullLength > CROSS_THREAD_REPLY_SUMMARY_LIMIT;

  const handleSelectTarget = async (
    target: EnvironmentThreadShell,
    send: ReturnType<typeof useCrossThreadSend>,
  ) => {
    if (sendingTargetId !== null) return;
    const targetRef = scopeThreadRef(target.environmentId, target.id);
    const latest = readThreadShell(targetRef);
    const source = readThreadShell(threadRef);
    if (
      !latest ||
      !canReceiveCrossThreadMessage(latest) ||
      latest.projectId !== target.projectId ||
      latest.worktreePath !== target.worktreePath ||
      latest.attachedParentThreadId !== target.attachedParentThreadId
    ) {
      toastManager.add({ type: "error", title: gt`This session cannot receive messages.` });
      return;
    }
    if (mode === "send") {
      const restriction = directSendRestriction(source, latest, m, send.pending);
      if (restriction || !canOperateThread) {
        toastManager.add({ type: "error", title: restriction ?? gt`Limited permissions` });
        return;
      }
    }
    const targetTitle = latest.title.trim() || gt`Untitled session`;
    const replyContext = buildReplyContext();

    if (mode === "insert") {
      insertIntoThreadComposer({
        targetRef,
        sourceRef: threadRef,
        sourceTitle: currentTitle,
        bodyText: replyBody,
        responseContext: replyContext,
      });
      onClose();
      toastManager.add({
        type: "success",
        title: gt`Inserted into "${{ title: targetTitle }}"`,
        actionProps: {
          children: gt`Open →`,
          onClick: () => onOpenThread(target.id, target.environmentId),
        },
      });
      return;
    }

    if (!source) return;
    setSendingTargetId(target.id);
    const receipt = await send
      .submit(
        () =>
          buildCrossThreadStartTurnInput({
            target: latest,
            source,
            sourceRef: threadRef,
            sourceParentId: currentShell?.attachedParentThreadId,
            sourceTitle: currentTitle,
            bodyText: replyBody,
            responseContext: replyContext,
          }),
        gt`Could not send to "${{ title: targetTitle }}"`,
      )
      .finally(() => setSendingTargetId(null));
    if (!receipt) return;
    if (receipt.cleared) onClose();
    toastManager.add({
      type: "success",
      title: send.confirmation(receipt, targetTitle, gt`Sent to "${{ title: targetTitle }}"`),
      actionProps: {
        children: gt`Open →`,
        onClick: () => onOpenThread(target.id, target.environmentId),
      },
    });
  };

  const handleNewAttachedFromReply = () => {
    if (!currentShell) return;
    const replyContext = buildReplyContext();
    onClose();
    void handleNewThread(scopeProjectRef(currentShell.environmentId, currentShell.projectId), {
      attachedParentThreadId: currentShell.id,
      initialPromptText: replyBody,
      seedResponseContext: replyContext,
    });
  };

  const renderTargetRow = (
    target: EnvironmentThreadShell,
    options?: {
      readonly badge?: string;
      readonly leadingPrefix?: string;
      readonly project?: ReturnType<typeof targetProjectLabel>;
    },
  ) => (
    <SendTargetRow
      key={scopedThreadKey(scopeThreadRef(target.environmentId, target.id))}
      target={target}
      source={currentShell}
      threadRef={threadRef}
      messageId={message.id}
      direct={mode === "send" && canOperateThread}
      options={options}
      busy={sendingTargetId !== null}
      onSelect={handleSelectTarget}
    />
  );

  const hasRelatedGroup =
    groups.parent !== null ||
    groups.children.length > 0 ||
    groups.siblings.length > 0 ||
    (canCreateAttachedChild && !query.trim());

  return (
    <div className="flex flex-col" data-send-to-thread-popover="">
      <div className="border-b border-border/60 p-2">
        <div className="relative flex items-center">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute start-2 size-3.5 text-muted-foreground"
          />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={gt`Search sessions, projects, or paths…`}
            aria-label={gt`Search target sessions`}
            className="h-7 w-full rounded-md border border-border/70 bg-background ps-7 pe-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:outline-hidden"
          />
        </div>
      </div>

      <div className="max-h-72 overflow-y-auto p-1" role="menu">
        {hasRelatedGroup ? (
          <div className="mb-1">
            <div className="px-2 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground">
              <T>Related</T>
            </div>
            {groups.parents.map((parent) =>
              renderTargetRow(parent, {
                badge: gt`Parent`,
                leadingPrefix: "↳",
              }),
            )}
            {groups.children.map((child) => renderTargetRow(child))}
            {groups.siblings.map((sibling) => renderTargetRow(sibling))}
            {canCreateAttachedChild && query.trim().length === 0 ? (
              <button
                type="button"
                role="menuitem"
                data-send-new-attached=""
                onClick={handleNewAttachedFromReply}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground/90 transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
              >
                <PlusIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                <span className="truncate text-sm">
                  <T>New attached session with this reply</T>
                </span>
              </button>
            ) : null}
          </div>
        ) : null}

        {groups.currentProject.length > 0 ? (
          <div className={cn(hasRelatedGroup && "border-t border-border/50 pt-1")}>
            <div className="px-2 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground">{gt`Current project`}</div>
            {groups.currentProject.map((other) => renderTargetRow(other))}
          </div>
        ) : null}
        {groups.otherProjects.length > 0 ? (
          <div className="border-t border-border/50 pt-1">
            <div className="px-2 pt-1 pb-0.5 text-2xs font-medium text-muted-foreground">{gt`Other projects`}</div>
            {groups.otherProjects.map(({ project, projectId, threads }) => (
              <section key={projectId} aria-label={project?.title ?? projectId}>
                {threads.map((thread) =>
                  renderTargetRow(thread, { project: targetProjectLabel(project, thread) }),
                )}
              </section>
            ))}
          </div>
        ) : null}
        {!hasRelatedGroup &&
        groups.currentProject.length === 0 &&
        groups.otherProjects.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-muted-foreground">
            <T>No matching sessions</T>
          </div>
        ) : null}
      </div>

      {exceedsSummaryLimit ? (
        <label
          data-send-full-text-toggle=""
          className="flex cursor-pointer items-center justify-between gap-2 border-t border-border/60 bg-muted/15 px-2.5 py-1.5 text-2xs text-muted-foreground select-none hover:text-foreground"
        >
          <span className="min-w-0 truncate tabular-nums">
            {includeFullText ? (
              <T>
                Full text (<Var>{replyResolution.fullLength}</Var> chars)
              </T>
            ) : (
              <T>Summary (~1200 chars)</T>
            )}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground/85">
            <input
              type="checkbox"
              checked={includeFullText}
              onChange={(event) => setIncludeFullText(event.target.checked)}
              className="size-3.5 cursor-pointer accent-primary"
            />
            <T>Include full text</T>
          </span>
        </label>
      ) : null}

      <div className="flex items-center gap-1 border-t border-border/60 bg-muted/25 p-1.5">
        <button
          type="button"
          data-send-mode="insert"
          aria-pressed={mode === "insert"}
          onClick={() => setMode("insert")}
          className={cn(
            "flex h-6 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors",
            mode === "insert"
              ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <FileInputIcon aria-hidden="true" className="size-3" />
          <span className="truncate">
            <T>Insert into composer</T>
          </span>
        </button>
        <button
          type="button"
          data-send-mode="send"
          aria-pressed={mode === "send"}
          disabled={!canOperateThread}
          onClick={() => setMode("send")}
          className={cn(
            "flex h-6 flex-1 cursor-pointer items-center justify-center gap-1 rounded-md px-2 text-2xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-45",
            mode === "send"
              ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <SendHorizontalIcon aria-hidden="true" className="size-3" />
          <span className="truncate">
            <T>Send immediately</T>
          </span>
        </button>
      </div>
    </div>
  );
}

function SendTargetRow({
  target,
  source,
  threadRef,
  messageId,
  options,
  busy,
  direct,
  onSelect,
}: {
  readonly target: EnvironmentThreadShell;
  readonly source: EnvironmentThreadShell | null;
  readonly threadRef: ScopedThreadRef;
  readonly messageId: ChatMessage["id"];
  readonly options:
    | {
        readonly badge?: string;
        readonly leadingPrefix?: string;
        readonly project?: ReturnType<typeof targetProjectLabel>;
      }
    | undefined;
  readonly direct: boolean;
  readonly busy: boolean;
  readonly onSelect: (
    target: EnvironmentThreadShell,
    send: ReturnType<typeof useCrossThreadSend>,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const environment = useEnvironmentLabel(target.environmentId) ?? target.environmentId;
  const connected = useEnvironmentConnected(target.environmentId);
  const send = useCrossThreadSend(
    threadRef.environmentId !== target.environmentId
      ? null
      : {
          environmentId: threadRef.environmentId,
          sourceThreadId: threadRef.threadId,
          targetThreadId: target.id,
          form: { forwardedMessageId: messageId },
        },
  );
  const reason = connected ? directSendRestriction(source, target, m, send.pending) : gt`Offline`;
  const status = resolveAttachedChildStatus(target);
  const title = target.title.trim() || gt`Untitled session`;
  const engineBadge = resolveThreadEngineBadge(target);
  const isBusy = send.sending;
  return (
    <div>
      <button
        type="button"
        role="menuitem"
        disabled={busy || isBusy || (direct && reason !== null)}
        data-send-target-thread={target.id}
        onClick={() => void onSelect(target, send)}
        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-foreground/90 transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-55"
      >
        {isBusy ? (
          <Spinner size="xs" />
        ) : options?.leadingPrefix ? (
          <CornerDownRightIcon
            aria-hidden="true"
            className="size-3 shrink-0 text-muted-foreground"
          />
        ) : null}
        <AttachedStatusDot status={status} />
        <span className="grid min-w-0 flex-1">
          <bdi className="truncate text-sm" dir={textDirection(title)}>
            {title}
          </bdi>
          <span className="truncate text-2xs text-muted-foreground">
            {[
              engineBadge,
              target.modelSelection.model,
              environment,
              threadRelationshipStatusLabel(
                connected ? resolveThreadActivityStatus(target) : "offline",
                m,
              ),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {reason && direct && <span className="text-2xs text-warning">{reason}</span>}
          {options?.project ? (
            <SharedTooltipTrigger
              side="top"
              label={options.project.path ?? options.project.label}
              render={<span className="truncate text-2xs text-muted-foreground" dir="auto" />}
            >
              {options.project.label}
            </SharedTooltipTrigger>
          ) : null}
        </span>
        {direct && send.retry ? <span>{gt`Retry`}</span> : null}
        {options?.badge ? (
          <span className="shrink-0 rounded-full border border-border/70 px-1.5 py-0.5 text-3xs leading-none font-medium text-muted-foreground">
            {options.badge}
          </span>
        ) : null}
      </button>
      {send.notice}
    </div>
  );
}
