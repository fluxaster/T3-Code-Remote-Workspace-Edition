import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationReadScope,
  type OrchestrationV2ThreadLinkMetadata,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useState } from "react";
import { readCachedArchivedTitle } from "~/lib/archivedThreadsState";
import { useHiddenThreadKeys, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentConnected } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";

type AttachedParentState =
  | { kind: "live"; shell: EnvironmentThreadShell }
  | { kind: "archived"; title: string }
  | { kind: "loading" | "unavailable"; title: string | null };

export function useAttachedParent(parent: ScopedThreadRef | null): AttachedParentState {
  const key = parent && threadKey(parent);
  const readable = useEnvironmentScope(parent?.environmentId ?? null, AuthOrchestrationReadScope);
  const connected = useEnvironmentConnected(parent?.environmentId ?? null);
  const hidden = useHiddenThreadKeys();
  const filtering = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const shell = useQuietThreadShell(parent);
  // Unknown threads have no tags to check, just like unloaded linked threads in a pull request.
  const visible =
    readable &&
    key !== null &&
    !hidden.has(key) &&
    (shell !== null || !filtering) &&
    shell?.deletedAt == null;
  const lookup = useEnvironmentQuery(
    visible && connected && parent && !shell
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId: parent.environmentId,
          input: { threadIds: [parent.threadId], includeArchivedAt: true },
        })
      : null,
  );
  const metadata: OrchestrationV2ThreadLinkMetadata | undefined =
    parent && visible ? lookup.data?.[parent.threadId] : undefined;
  const settled = lookup.isSuccess && !lookup.isPending;
  const cached = visible && parent && !shell && !settled ? readCachedArchivedTitle(parent) : null;
  const [previous, setPrevious] = useState<{ key: string | null; title: string | null }>({
    key: null,
    title: null,
  });
  const title = visible
    ? (shell?.title ??
      metadata?.title ??
      cached ??
      (!settled && previous.key === key ? previous.title : null))
    : null;
  if (key !== previous.key || title !== previous.title) setPrevious({ key, title });
  if (!visible) return { kind: "unavailable", title: null };
  if (shell && !shell.archivedAt) return { kind: "live", shell };
  if (title !== null && (shell?.archivedAt || metadata?.archivedAt || cached !== null)) {
    return { kind: "archived", title };
  }
  return {
    kind: connected && !settled && !lookup.error ? "loading" : "unavailable",
    title,
  };
}
