import { type EnvironmentId, isListedThreadLineage } from "@t3tools/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function planProjectRemoval<
  Thread extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
>(
  options: {
    readonly members: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> & {
        readonly environmentLabel?: string | null;
      }
    >;
    readonly groupMemberCount: number;
    readonly hasOtherMembers: boolean;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
    /** The shell sequence `threads` were read at, per environment. */
    readonly snapshotSequence?: (environmentId: EnvironmentId) => number | undefined;
  },
  resolve: M = mSource,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
  const projectThreads = threads.filter((thread) =>
    memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount =
    projectThreads.filter((thread) => isListedThreadLineage(thread.lineage)).length +
    (options.unloadedThreadCount ?? 0);
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
      : targetKind === "checkout"
        ? resolve(msg`Remove checkout "${{ label: targetLabel }}"?`)
        : resolve(msg`Remove project "${{ label: targetLabel }}"?`),
    ...(singleMember
      ? [
          resolve(msg`Path: ${{ path: singleMember.workspaceRoot }}`),
          ...(singleMember.environmentLabel
            ? [resolve(msg`Environment: ${{ environment: singleMember.environmentLabel }}`)]
            : []),
        ]
      : [resolve(msg`This removes ${{ count: members.length }} grouped project entries.`)]),
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from T3 Code. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from T3 Code. Provider sessions are kept."),
          ),
        ]),
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected.")),
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  // Read now, with `threads`: a later sequence would vouch for threads this confirm never counted.
  const sequences = new Map(
    members.map((member) => [
      member.environmentId,
      options.snapshotSequence?.(member.environmentId),
    ]),
  );
  /** What a member's delete sends so the server refuses threads this confirm did not count. */
  const confirmedThreads = (member: Pick<EnvironmentProject, "id" | "environmentId">) => {
    const snapshotSequence = sequences.get(member.environmentId);
    return snapshotSequence === undefined
      ? {}
      : {
          expectedThreadIds: projectThreads.flatMap((thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id
              ? [thread.id]
              : [],
          ),
          snapshotSequence,
        };
  };

  return { projectThreads, isWholeGroup, targetKind, confirmationMessage, confirmedThreads };
}

export interface RemovalDraftVersion {
  readonly session?: object | undefined;
  readonly content?: object | undefined;
  readonly hasContent: boolean;
  readonly busy: boolean;
}

/** Both stores replace their immutable draft/session objects on edits. Compare immediately
 * before each operation, including when another draft's migration changed a mapping. */
export function captureRemovalDrafts<Id>(
  ids: Iterable<Id>,
  read: (id: Id) => RemovalDraftVersion | undefined,
) {
  const rows = Array.from(ids).flatMap((id) => {
    const version = read(id);
    return version ? [{ id, version }] : [];
  });
  return {
    count: rows.filter(({ version }) => version.hasContent).length,
    movable: rows.filter(({ version }) => version.hasContent && !version.busy).length,
    apply(operations: {
      readonly keepContent: (id: Id) => void;
      readonly clearEmpty: (id: Id) => void;
    }) {
      for (const { id, version } of rows) {
        if (version.busy) continue;
        const current = read(id);
        if (
          !current ||
          current.busy ||
          current.hasContent !== version.hasContent ||
          current.session !== version.session ||
          current.content !== version.content
        )
          continue;
        if (version.hasContent) operations.keepContent(id);
        else operations.clearEmpty(id);
      }
    },
  };
}

export function removalDraftSummary(
  message: string,
  label: string,
  plan: { readonly count: number; readonly movable: number },
  destination?: string,
) {
  if (plan.count === 0) return message;
  const summary = [message];
  if (destination && plan.movable) {
    summary.push(`${label} × ${plan.movable} → ${destination}`);
  }
  const kept = destination ? plan.count - plan.movable : plan.count;
  if (kept > 0) summary.push(`${label} × ${kept}`);
  return summary.join("\n");
}
