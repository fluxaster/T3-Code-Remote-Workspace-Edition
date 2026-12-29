import { describe, expect, it } from "vite-plus/test";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { v2ThreadShell, v2Now } from "./orchestrationV2TestFixtures.ts";
import { resolveThreadActivityStatus, subagentActivityStatus } from "./threadStatus.ts";
import * as DateTime from "effect/DateTime";

import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  resolveMergeBackTargetThreadId,
  selectLatestSubagentsByChildThread,
  threadRelationshipRowStatus,
} from "./threadRelationships.ts";

describe("thread relationships", () => {
  it("prefers pending approvals over questions on linked tasks and ignores expired requests", () => {
    const question = { requestId: RuntimeRequestId.make("q"), kind: "question" as const };
    const approval = { requestId: RuntimeRequestId.make("a"), kind: "approval" as const };
    const running = { status: "running" as const };
    for (const pendingRequests of [
      [question, approval],
      [approval, question],
    ]) {
      expect(subagentActivityStatus({ ...running, pendingRequests }, null, true)).toBe(
        "waiting_approval",
      );
    }
    expect(
      subagentActivityStatus(
        { ...running, pendingRequests: [{ ...approval, status: "expired" }, question] },
        null,
        true,
      ),
    ).toBe("waiting_input");
    expect(subagentActivityStatus(running, null, false)).toBe("offline");
    expect(subagentActivityStatus(running, null, true)).toBe("working");
  });

  it.each([["running", "completed"]])(
    "keeps parent %s independent of child %s",
    (parentStatus, childStatus) => {
      const parent = ThreadId.make("parent");
      const child = ThreadId.make("child");
      const graph = deriveThreadRelationshipGraph({
        threads: [
          {
            id: parent,
            activityRunStatus: parentStatus,
            status: "cancelled",
            lineage: { parentThreadId: null },
          },
          {
            id: child,
            activityRunStatus: childStatus,
            lineage: { parentThreadId: parent, relationshipToParent: "fork" },
          },
        ] as never,
        projection: null,
      });
      expect(
        threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, child)[0]!),
      ).toBe("working");
      expect(
        threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent)[0]!),
      ).toBe(childStatus);
    },
  );

  it("keeps an approval above running work in both directions and includes manual links", () => {
    const parent = {
      ...v2ThreadShell,
      activityRunStatus: "running" as const,
      pendingRuntimeRequest: {
        kind: "command" as const,
        id: RuntimeRequestId.make("approve"),
        createdAt: v2Now,
      },
    };
    const attached = {
      ...v2ThreadShell,
      id: ThreadId.make("attached"),
      attachedParentThreadId: parent.id,
      status: "running" as const,
      blockedOnThreadWait: true,
    };
    const graph = deriveThreadRelationshipGraph({ threads: [attached, parent], projection: null });
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, attached.id)[0]!),
    ).toBe("waiting_approval");
    expect(
      threadRelationshipRowStatus(graph, immediateThreadRelationships(graph, parent.id)[0]!),
    ).toBe("waiting_child");
    expect(
      resolveThreadActivityStatus({
        ...parent,
        pendingRuntimeRequest: null,
        connectionPhase: "offline",
      }),
    ).toBe("offline");
    expect(resolveThreadActivityStatus({ ...parent, hasPendingUserInput: true })).toBe(
      "waiting_approval",
    );
    expect(
      resolveThreadActivityStatus({ status: "running", pendingSubagentRequest: "user_input" }),
    ).toBe("waiting_input");
    expect(resolveThreadActivityStatus({ status: "queued" })).toBe("queued");
    expect(resolveThreadActivityStatus({ status: "interrupted" })).toBe("stopped");
    expect(resolveThreadActivityStatus({ status: "failed" })).toBe("failed");
    expect(
      resolveThreadActivityStatus({
        status: "completed",
        pendingBackgroundTasks: [{ kind: "subagent", taskId: "background" }],
      }),
    ).toBe("waiting_child");
    expect(resolveThreadActivityStatus({ status: "completed" })).toBe("completed");
  });

  it.each(["fork", "subagent"] as const)(
    "keeps the parent edge of an opened %s omitted from the shell",
    (relationshipToParent) => {
      const parent = ThreadId.make("parent");
      const child = ThreadId.make("omitted-child");
      const projection = {
        thread: {
          id: child,
          forkedFrom:
            relationshipToParent === "fork"
              ? { type: "run", threadId: parent, runId: "source-run" }
              : null,
          lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent },
        },
        subagents: [],
        contextTransfers: [],
      } as never;
      const graph = deriveThreadRelationshipGraph({ threads: [], projection });
      expect(immediateThreadRelationships(graph, child)).toEqual([
        expect.objectContaining({
          threadId: parent,
          edge: expect.objectContaining({
            sourceThreadId: parent,
            targetThreadId: child,
            kind: relationshipToParent,
          }),
        }),
      ]);
      expect(resolveMergeBackTargetThreadId(projection)).toBe(
        relationshipToParent === "fork" ? parent : null,
      );
    },
  );

  it("combines subagent and transfer edges with archived shell state", () => {
    const parent = ThreadId.make("thread-parent");
    const child = ThreadId.make("thread-child");
    const transferTarget = ThreadId.make("thread-transfer");
    const graph = deriveThreadRelationshipGraph({
      threads: [
        {
          id: parent,
          title: "Parent",
          status: "completed",
          archivedAt: null,
          forkedFrom: null,
          lineage: { rootThreadId: parent, parentThreadId: null, relationshipToParent: null },
        },
        {
          id: child,
          title: "Subagent",
          status: "completed",
          archivedAt: "2026-06-24T00:00:00.000Z",
          forkedFrom: null,
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          },
        },
      ] as never,
      projection: {
        thread: { id: parent },
        subagents: [{ childThreadId: child, status: "completed" }],
        contextTransfers: [
          {
            sourceThreadId: child,
            targetThreadId: transferTarget,
            status: "completed",
          },
        ],
      } as never,
    });

    expect(graph.nodes.get(child)?.thread?.archivedAt).not.toBeNull();
    expect(graph.nodes.get(transferTarget)?.missing).toBe(true);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceThreadId: parent,
          targetThreadId: child,
          kind: "subagent",
        }),
        expect.objectContaining({
          sourceThreadId: child,
          targetThreadId: transferTarget,
          kind: "transfer",
        }),
      ]),
    );
  });

  it("resolves merge-back only for forks and prefers the recorded fork source", () => {
    const source = ThreadId.make("thread-source");
    const fallbackParent = ThreadId.make("thread-parent");
    const fork = ThreadId.make("thread-fork");

    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: { type: "run", threadId: source, runId: "run-source" },
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(source);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "fork",
          },
        },
      } as never),
    ).toBe(fallbackParent);
    expect(
      resolveMergeBackTargetThreadId({
        thread: {
          id: fork,
          forkedFrom: null,
          lineage: {
            rootThreadId: source,
            parentThreadId: fallbackParent,
            relationshipToParent: "subagent",
          },
        },
      } as never),
    ).toBeNull();
  });
});

const current = ThreadId.make("thread-current");

describe("web thread lineage ordering", () => {
  it("prefers a newer pending follow-up over a completed task, but keeps a running task over a queued follow-up stamped later", () => {
    const childA = ThreadId.make("thread-child-followup");
    const childB = ThreadId.make("thread-child-running");
    const earlier = DateTime.makeUnsafe("2026-06-01T10:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-06-01T10:05:00.000Z");

    const selected = selectLatestSubagentsByChildThread([
      {
        id: "pending-after-completed",
        childThreadId: childA,
        status: "pending",
        startedAt: null,
        updatedAt: later,
      },
      {
        id: "completed-older",
        childThreadId: childA,
        status: "completed",
        startedAt: earlier,
        updatedAt: earlier,
      },
      {
        id: "queued-behind-running",
        childThreadId: childB,
        status: "pending",
        startedAt: later,
        updatedAt: later,
      },
      {
        id: "still-running",
        childThreadId: childB,
        status: "running",
        startedAt: earlier,
        updatedAt: earlier,
      },
    ]);

    expect(selected.get(childA)?.id).toBe("pending-after-completed");
    expect(selected.get(childB)?.id).toBe("still-running");

    const graph = deriveThreadRelationshipGraph({
      threads: [],
      projection: {
        thread: {
          id: current,
          forkedFrom: null,
          lineage: { rootThreadId: current, parentThreadId: null, relationshipToParent: null },
        },
        subagents: [
          {
            childThreadId: childA,
            status: "pending",
            startedAt: null,
            updatedAt: later,
          },
          {
            childThreadId: childA,
            status: "completed",
            startedAt: earlier,
            updatedAt: earlier,
          },
          {
            childThreadId: childB,
            status: "pending",
            startedAt: later,
            updatedAt: later,
          },
          {
            childThreadId: childB,
            status: "running",
            startedAt: earlier,
            updatedAt: earlier,
          },
        ],
        contextTransfers: [],
      } as never,
    });
    expect(graph.edges).toEqual([
      {
        sourceThreadId: current,
        targetThreadId: childA,
        kind: "subagent",
        status: "pending",
      },
      {
        sourceThreadId: current,
        targetThreadId: childB,
        kind: "subagent",
        status: "running",
      },
    ]);
  });
});
