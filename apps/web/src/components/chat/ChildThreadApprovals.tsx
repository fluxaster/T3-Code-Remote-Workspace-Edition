import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import type {
  ChildThreadApproval,
  ChildThreadQuestion,
  ChildThreadRequests,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  approvalAllows,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useEnvironmentLabel } from "../../state/environments";
import { useProject } from "../../state/entities";
import { resolveThreadEngineBadge } from "../../lib/crossThreadCommunication";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { childRequestCounts } from "./ThreadActivityBanners";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

type OpenSource = (
  id: ScopedThreadRef["threadId"],
  environment: ScopedThreadRef["environmentId"],
) => void;

// Keep the shared action buttons' translated names and append the named region.
function labelCardButtons(region: HTMLElement | null) {
  if (!region) return;
  const buttons = Array.from(region.querySelectorAll("button"), (button, index) => {
    const id = button.id;
    const labelledBy = button.getAttribute("aria-labelledby");
    if (!id) button.id = `${region.id}-action-${index}`;
    button.setAttribute("aria-labelledby", `${labelledBy ?? button.id} ${region.id}`);
    return () => {
      if (!id) button.removeAttribute("id");
      if (labelledBy === null) button.removeAttribute("aria-labelledby");
      else button.setAttribute("aria-labelledby", labelledBy);
    };
  });
  return () => {
    for (const restore of buttons) restore();
  };
}

function RequestHeader({
  entry,
  title,
  onOpenThread,
}: {
  entry: ChildThreadApproval | ChildThreadQuestion;
  title: string;
  onOpenThread: OpenSource;
}) {
  const gt = useGT();
  const { shell, thread } = entry;
  const environment = useEnvironmentLabel(thread.environmentId);
  const project = useProject(scopeProjectRef(thread.environmentId, shell.projectId));
  const summary = [
    resolveThreadEngineBadge(shell),
    shell.modelSelection.model,
    environment ?? thread.environmentId,
    project?.title,
    shell.worktreePath ?? project?.workspaceRoot,
    shell.branch,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="mb-2 flex flex-wrap items-start justify-between gap-1">
      <div className="min-w-0 flex-1 basis-48">
        <p className="font-medium wrap-anywhere">
          {"approval" in entry ? (
            <T>
              Approval needed from <Var>{title}</Var>
            </T>
          ) : (
            gt`Question in ${{ title }}`
          )}
        </p>
        <p className="mt-0.5 text-muted-foreground wrap-anywhere">{summary}</p>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={() => onOpenThread(thread.threadId, thread.environmentId)}
      >
        {gt`Open source session`}
      </Button>
    </div>
  );
}

function ChildApproval({
  id,
  entry,
  sourceTitle,
  onOpenThread,
}: {
  id: string;
  entry: ChildThreadApproval;
  sourceTitle: string | undefined;
  onOpenThread: OpenSource;
}) {
  const title = sourceTitle ?? entry.title;
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  return (
    <section
      id={id}
      tabIndex={-1}
      ref={sourceTitle ? labelCardButtons : undefined}
      aria-label={gt`Approval from ${{ title }}`}
      className="scroll-mt-11 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <RequestHeader entry={entry} title={title} onOpenThread={onOpenThread} />
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          allowedDecisions={approval.allowedDecisions}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding || !approvalAllows(approval, decision)) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ChildQuestion({
  id,
  entry,
  sourceTitle,
  onOpenThread,
}: {
  id: string;
  entry: ChildThreadQuestion;
  sourceTitle: string | undefined;
  onOpenThread: OpenSource;
}) {
  const title = sourceTitle ?? entry.title;
  const { thread, userInput } = entry;
  const gt = useGT();
  const canRespond = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const [draft, setDraft] = useState<Record<string, PendingUserInputDraftAnswer>>(() =>
    seedUserInputDraftAnswers<PendingUserInputDraftAnswer>(userInput.questions, {}),
  );
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const disabled = !canRespond || responding || userInput.responseCapability === "not_resumable";
  const answers = buildPendingUserInputAnswers(userInput.questions, draft);
  const submit = async () => {
    if (disabled || answers === null) return;
    setResponding(true);
    setError(null);
    const result = await respond({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId: userInput.requestId, answers },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error ? failure.message : gt`Could not send your answer. Try again.`,
        );
      }
      setResponding(false);
    }
  };
  return (
    <section
      id={id}
      tabIndex={-1}
      ref={sourceTitle ? labelCardButtons : undefined}
      aria-label={gt`Question in ${{ title }}`}
      className="scroll-mt-11 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <RequestHeader entry={entry} title={title} onOpenThread={onOpenThread} />
      {userInput.questions.map((question) => (
        <fieldset key={question.id} className="mb-2 min-w-0" disabled={disabled}>
          <legend className="mb-1 whitespace-pre-wrap wrap-anywhere">{question.question}</legend>
          <div className="flex flex-wrap gap-1">
            {question.options.map((option) => {
              const value = option.value ?? option.label;
              const selected = isPendingUserInputOptionSelected(
                question,
                draft[question.id],
                value,
              );
              return (
                <Button
                  key={value}
                  size="sm-multiline"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  title={option.description}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      [question.id]: togglePendingUserInputOptionSelection(
                        question,
                        current[question.id],
                        value,
                      ),
                    }))
                  }
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
          {question.allowCustomAnswer !== false ? (
            <div className="mt-1">
              <Textarea
                rows={2}
                size="sm"
                aria-label={question.header}
                placeholder={gt`Type your answer`}
                value={draft[question.id]?.customAnswer ?? ""}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((current) => ({
                    ...current,
                    [question.id]: setPendingUserInputCustomAnswer(
                      question,
                      current[question.id],
                      value,
                    ),
                  }));
                }}
              />
            </div>
          ) : null}
        </fieldset>
      ))}
      {userInput.responseCapability === "not_resumable" ? (
        <p className="text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : (
        <Button size="sm" disabled={disabled || answers === null} onClick={() => void submit()}>
          {userInput.questions.length > 1 ? gt`Submit answers` : gt`Submit answer`}
        </Button>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({
  requests,
  onOpenThread,
}: {
  requests: ChildThreadRequests;
  onOpenThread: OpenSource;
}) {
  const m = useMessages();
  const prefix = useId();
  if (requests.children.length === 0) return null;
  const cards = [...requests.approvals, ...requests.questions].map((entry) => {
    const { environmentId, threadId } = entry.thread;
    const request = "approval" in entry ? entry.approval : entry.userInput;
    const key = userInputDraftKey(environmentId, threadId, request.requestId);
    return { entry, key, id: `${prefix}-${encodeURIComponent(key)}` };
  });
  const firstCard = new Map<string, string>();
  type Child = ChildThreadRequests["children"][number];
  const titleCounts = new Map<string, number>();
  const suffixCounts = new Map<string, number>();
  const keyOf = (child: Child) => JSON.stringify([child.environmentId, child.id]);
  const suffixKey = (child: Child) =>
    JSON.stringify([child.title, child.environmentId, child.id.slice(-8)]);
  for (const { entry, id } of cards) {
    const key = keyOf(entry.shell);
    if (!firstCard.has(key)) firstCard.set(key, id);
  }
  for (const child of requests.children) {
    titleCounts.set(child.title, (titleCounts.get(child.title) ?? 0) + 1);
    const suffix = suffixKey(child);
    suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
  }
  const sourceLabel = (child: Child) => {
    if (titleCounts.get(child.title) === 1) return "";
    const unique = suffixCounts.get(suffixKey(child)) === 1;
    return `${child.environmentId} · #${unique ? child.id.slice(-8) : child.id}`;
  };
  return (
    <div className="mb-2 flex max-h-[min(20rem,32dvh)] flex-col gap-2 overflow-auto overscroll-contain">
      <div className="sticky top-0 z-10 flex shrink-0 items-center gap-2 overflow-x-auto bg-background py-1 text-xs font-medium">
        <span role="status" className="shrink-0">
          {childRequestCounts(requests, m)}
        </span>
        {requests.children.map((child) => {
          const key = keyOf(child);
          const cardId = firstCard.get(key);
          const source = sourceLabel(child);
          return (
            <Button
              key={key}
              variant="ghost"
              size="sm"
              aria-controls={cardId}
              onClick={(event) => {
                const card = cardId && event.currentTarget.ownerDocument.getElementById(cardId);
                if (card) card.focus();
                else onOpenThread(child.id, child.environmentId);
              }}
            >
              <span className="max-w-36 truncate">{child.title}</span>
              {source && <span className="text-muted-foreground">{source}</span>}
            </Button>
          );
        })}
      </div>
      {cards.map(({ entry, key, id }) => {
        const source = sourceLabel(entry.shell);
        const sourceTitle = source ? `${entry.title} · ${source}` : undefined;
        const props = { id, sourceTitle, onOpenThread };
        return "approval" in entry ? (
          <ChildApproval key={key} entry={entry} {...props} />
        ) : (
          <ChildQuestion key={key} entry={entry} {...props} />
        );
      })}
    </div>
  );
}
