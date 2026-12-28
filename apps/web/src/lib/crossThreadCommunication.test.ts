import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  MessageId,
  OrchestrationV2DispatchCommandError,
  TurnItemId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { createCrossThreadSends } from "@t3tools/client-runtime/state/cross-thread-send";
import { responseContextRecord } from "./composerContextRecords";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { seedAttachedDraftInitialContext } from "~/hooks/useHandleNewThread";
import {
  detachEmptyAttachedDraftOnProjectSwitch,
  moveDraftToProject,
} from "~/lib/moveDraftToProject";
import { makeThreadFixture } from "~/test-fixtures";
import {
  buildCrossThreadStartTurnInput,
  classifyCrossThreadSender,
  CROSS_THREAD_REPLY_SUMMARY_LIMIT,
  extractLatestAssistantConclusion,
  insertIntoThreadComposer,
  resolveCrossThreadReplyBody,
  resolveThreadEngineBadge,
  selectCrossThreadTargetGroups,
} from "./crossThreadCommunication";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_ID = ProjectId.make("proj-1");

describe("seedAttachedDraftInitialContext", () => {
  it("auto-injects parent thread context chip and optional initial prompt into a new attached draft", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-auto-parent-ctx");
    const parentId = ThreadId.make("parent-thread-1");
    const parentRef = scopeThreadRef(ENV_LOCAL, parentId);
    const expectedRecord = threadContextRecord(parentRef, "Main Architecture Thread");

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-proj-1",
        scopeProjectRef(ENV_LOCAL, PROJECT_ID),
        draftId,
        {
          threadId: ThreadId.make("child-thread-1"),
          attachedParentThreadId: parentId,
        },
      );

      seedAttachedDraftInitialContext({
        draftId,
        attachedParentThread: {
          environmentId: ENV_LOCAL,
          id: parentId,
          title: "Main Architecture Thread",
        },
        initialPromptText: "Verify edge cases for token refresh",
        hasExistingContent: false,
      });

      const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
      expect(draft?.threadContexts).toEqual([expectedRecord]);
      expect(draft?.prompt).toContain("Verify edge cases for token refresh");
      expect(draft?.prompt).toContain(expectedRecord.contextId);
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("preserves existing user prompt while still ensuring the parent context chip is present", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-preserve-user-prompt");
    const parentId = ThreadId.make("parent-thread-2");

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-proj-1",
        scopeProjectRef(ENV_LOCAL, PROJECT_ID),
        draftId,
        {
          threadId: ThreadId.make("child-thread-2"),
          attachedParentThreadId: parentId,
        },
      );
      store.setPrompt(draftId, "User already started typing");

      seedAttachedDraftInitialContext({
        draftId,
        attachedParentThread: {
          environmentId: ENV_LOCAL,
          id: parentId,
          title: "Parent Session",
        },
        initialPromptText: "Should not overwrite",
        hasExistingContent: true,
      });

      const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
      expect(draft?.prompt).toContain("User already started typing");
      expect(draft?.prompt).not.toContain("Should not overwrite");
      expect(draft?.threadContexts).toHaveLength(1);
      expect(draft?.threadContexts[0]?.threadId).toBe(parentId);
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("P1-R2-09: strips auto-injected parent context chip on unnest while preserving user prompt and manual chips", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-unnest-clean-parent-chip");
    const parentId = ThreadId.make("parent-thread-unnest");
    const manualId = ThreadId.make("manual-ref-thread");
    const manualRecord = threadContextRecord(
      scopeThreadRef(ENV_LOCAL, manualId),
      "Manual Reference Session",
    );

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-proj-1",
        scopeProjectRef(ENV_LOCAL, PROJECT_ID),
        draftId,
        {
          threadId: ThreadId.make("child-thread-unnest"),
          attachedParentThreadId: parentId,
        },
      );
      seedAttachedDraftInitialContext({
        draftId,
        attachedParentThread: {
          environmentId: ENV_LOCAL,
          id: parentId,
          title: "Parent Architecture",
        },
        initialPromptText: "My handwritten notes",
        hasExistingContent: false,
      });
      store.addThreadContexts(draftId, [manualRecord], { insertAtCaret: false });

      expect(
        useComposerDraftStore.getState().getDraftSession(draftId)
          ?.autoAttachedParentContextThreadId,
      ).toBe(parentId);
      expect(
        useComposerDraftStore.getState().getComposerDraft(draftId)?.threadContexts,
      ).toHaveLength(2);

      // Unnesting removes ONLY the auto-injected parent chip + its inline ref.
      store.setDraftThreadContext(draftId, { attachedParentThreadId: null });

      const afterSession = useComposerDraftStore.getState().getDraftSession(draftId);
      const afterDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
      expect(afterSession?.attachedParentThreadId).toBeUndefined();
      expect(afterSession?.autoAttachedParentContextThreadId).toBeUndefined();
      expect(afterDraft?.threadContexts).toEqual([manualRecord]);
      expect(afterDraft?.prompt).toContain("My handwritten notes");
      expect(afterDraft?.prompt).toContain(manualRecord.contextId);
      expect(afterDraft?.prompt).not.toContain(parentId);
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("P1-R2-09: strips auto-injected parent chip on project/environment switch while keeping handwritten text and manual chips", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-move-clean-parent-chip");
    const parentId = ThreadId.make("parent-thread-move");
    const manualId = ThreadId.make("manual-ref-move");
    const manualRecord = threadContextRecord(
      scopeThreadRef(ENV_LOCAL, manualId),
      "Kept Manual Context",
    );
    const targetRemoteProject = {
      id: ProjectId.make("proj-remote-2"),
      environmentId: ENV_REMOTE,
      title: "Remote Repo",
      workspaceRoot: "/srv/remote-repo",
      archivedAt: null,
    } as never;

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-proj-1",
        scopeProjectRef(ENV_LOCAL, PROJECT_ID),
        draftId,
        {
          threadId: ThreadId.make("child-thread-move"),
          attachedParentThreadId: parentId,
        },
      );
      seedAttachedDraftInitialContext({
        draftId,
        attachedParentThread: {
          environmentId: ENV_LOCAL,
          id: parentId,
          title: "Old Project Parent",
        },
        initialPromptText: "Investigate deployment latency",
        hasExistingContent: false,
      });
      store.addThreadContexts(draftId, [manualRecord], { insertAtCaret: false });

      expect(moveDraftToProject(draftId, targetRemoteProject)).toBe(true);

      const movedSession = useComposerDraftStore.getState().getDraftSession(draftId);
      const movedDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
      expect(movedSession?.environmentId).toBe(ENV_REMOTE);
      expect(movedSession?.attachedParentThreadId).toBeUndefined();
      expect(movedSession?.autoAttachedParentContextThreadId).toBeUndefined();
      expect(movedDraft?.threadContexts).toEqual([manualRecord]);
      expect(movedDraft?.prompt).toContain("Investigate deployment latency");
      expect(movedDraft?.prompt).toContain(manualRecord.contextId);
      expect(movedDraft?.prompt).not.toContain(parentId);
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });

  it("P1-R2-09: untouched attached draft (only auto parent chip) detaches and clears parent chip cleanly on project switch", () => {
    const store = useComposerDraftStore.getState();
    const draftId = DraftId.make("draft-empty-auto-parent");
    const parentId = ThreadId.make("parent-thread-empty");
    const otherProject = {
      id: ProjectId.make("proj-2"),
      environmentId: ENV_LOCAL,
      title: "Project Two",
      workspaceRoot: "/repo/two",
      archivedAt: null,
    } as never;

    try {
      store.setLogicalProjectDraftThreadId(
        "logical-proj-1",
        scopeProjectRef(ENV_LOCAL, PROJECT_ID),
        draftId,
        {
          threadId: ThreadId.make("child-thread-empty"),
          attachedParentThreadId: parentId,
        },
      );
      seedAttachedDraftInitialContext({
        draftId,
        attachedParentThread: {
          environmentId: ENV_LOCAL,
          id: parentId,
          title: "Parent One",
        },
        hasExistingContent: false,
      });

      // Because there is no user content beyond the auto-injected parent chip, moveDraftToProject
      // returns false so callers open the target project's own draft and detach cleanly.
      expect(moveDraftToProject(draftId, otherProject)).toBe(false);
      expect(detachEmptyAttachedDraftOnProjectSwitch(draftId, otherProject)).toBe(true);

      const afterSession = useComposerDraftStore.getState().getDraftSession(draftId);
      const afterDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
      expect(afterSession?.attachedParentThreadId).toBeUndefined();
      expect(afterSession?.autoAttachedParentContextThreadId).toBeUndefined();
      expect(afterDraft).toBeNull();
    } finally {
      useComposerDraftStore.getState().clearDraftThread(draftId);
    }
  });
});

describe("classifyCrossThreadSender", () => {
  const parentId = ThreadId.make("parent");
  const childId = ThreadId.make("child");
  const peerId = ThreadId.make("peer");

  it("classifies parent, child, peer, linked-environment, and non-cross-thread senders", () => {
    expect(
      classifyCrossThreadSender({
        currentThreadId: childId,
        currentAttachedParentThreadId: parentId,
        senderThreadId: parentId,
        senderAttachedParentThreadId: null,
      }),
    ).toBe("parent");

    expect(
      classifyCrossThreadSender({
        currentThreadId: parentId,
        currentAttachedParentThreadId: null,
        senderThreadId: childId,
        senderAttachedParentThreadId: parentId,
      }),
    ).toBe("child");

    expect(
      classifyCrossThreadSender({
        currentThreadId: parentId,
        currentAttachedParentThreadId: null,
        senderThreadId: peerId,
        senderAttachedParentThreadId: null,
      }),
    ).toBe("peer");

    expect(
      classifyCrossThreadSender({
        currentThreadId: childId,
        currentAttachedParentThreadId: parentId,
        senderThreadId: parentId,
        senderAttachedParentThreadId: null,
        isLinkedEnvironment: true,
      }),
    ).toBe("peer");

    expect(
      classifyCrossThreadSender({
        currentThreadId: parentId,
        currentAttachedParentThreadId: null,
        senderThreadId: null,
        senderAttachedParentThreadId: null,
      }),
    ).toBeNull();
  });
});

describe("extractLatestAssistantConclusion & resolveThreadEngineBadge", () => {
  it("picks the latest completed non-empty assistant message and truncates cleanly", () => {
    const items = [
      { item: { type: "user_message", status: "completed", text: "Check bug" } },
      { item: { type: "assistant_message", status: "completed", text: "Earlier finding." } },
      {
        item: {
          type: "assistant_message",
          status: "completed",
          text: "Root cause confirmed in parser.",
        },
      },
      { item: { type: "assistant_message", status: "running", text: "Still streaming..." } },
    ] as const;
    expect(extractLatestAssistantConclusion(items)).toBe("Root cause confirmed in parser.");
    expect(
      extractLatestAssistantConclusion([
        { item: { type: "user_message", status: "completed", text: "Hi" } },
      ]),
    ).toBeNull();
  });

  it("resolves concise engine micro-badges for Claude, Codex, and Gemini threads", () => {
    const claudeThread = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("t-claude"),
      runtime: {
        status: "idle",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("claude"),
        providerName: "Claude Code",
        lastError: null,
        updatedAt: "2026-03-01T10:00:00.000Z",
      },
    });
    const codexThread = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("t-codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtime: null,
    });
    const geminiThread = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("t-gemini"),
      modelSelection: { instanceId: ProviderInstanceId.make("gemini"), model: "gemini-2.5-pro" },
      runtime: null,
    });

    expect(resolveThreadEngineBadge(claudeThread)).toBe("Claude");
    expect(resolveThreadEngineBadge(codexThread)).toBe("Codex");
    expect(resolveThreadEngineBadge(geminiThread)).toBe("Gemini");
  });
});

describe("insertIntoThreadComposer & buildCrossThreadStartTurnInput", () => {
  it("inserts source thread context chip and summary into target composer draft", () => {
    const targetRef = scopeThreadRef(ENV_LOCAL, ThreadId.make("target-parent"));
    const sourceRef = scopeThreadRef(ENV_LOCAL, ThreadId.make("source-child"));
    try {
      useComposerDraftStore.getState().setPrompt(targetRef, "Existing notes");
      insertIntoThreadComposer({
        targetRef,
        sourceRef,
        sourceTitle: "Debug Child",
        bodyText: "All tests pass now.",
      });
      const draft = useComposerDraftStore.getState().getComposerDraft(targetRef);
      expect(draft?.threadContexts).toHaveLength(1);
      expect(draft?.threadContexts[0]?.threadId).toBe(sourceRef.threadId);
      expect(draft?.prompt).toContain("Existing notes");
      expect(draft?.prompt).toContain("All tests pass now.");
    } finally {
      useComposerDraftStore.getState().clearComposerContent(targetRef);
    }
  });

  const sourceThreadId = ThreadId.make("source");
  const targetThreadId = ThreadId.make("target");
  const scope = {
    environmentId: ENV_LOCAL,
    sourceThreadId,
    targetThreadId,
    form: "report",
  } as const;
  const build = (target = targetThreadId, text = "Ship fix") =>
    buildCrossThreadStartTurnInput({
      target: makeThreadFixture({ id: target, projectId: PROJECT_ID, environmentId: ENV_LOCAL }),
      sourceRef: scopeThreadRef(ENV_LOCAL, sourceThreadId),
      sourceTitle: "Investigation",
      sourceParentId: target,
      bodyText: text,
    });
  function session() {
    const saved = new Map<string, string>();
    return () =>
      createCrossThreadSends(() => ({
        getItem: (key) => saved.get(key) ?? null,
        setItem: (key, value) => {
          saved.set(key, value);
        },
      }));
  }

  it("carries the displayed project, workspace, sender and directed relationship", () => {
    const input = build();
    expect(input).toMatchObject({
      threadId: targetThreadId,
      senderThreadId: sourceThreadId,
      expectedProjectId: PROJECT_ID,
      expectedWorktreePath: null,
      expectedAttachedParent: { childThreadId: sourceThreadId, parentThreadId: targetThreadId },
    });
    expect(input.message.text).toContain("Ship fix");
    expect(input.message.context.records.map((record) => record.kind)).toEqual(["thread"]);
  });

  it.each(["started", "queued", "steered", "restarted"] as const)(
    "passes the confirmed %s delivery through the send slot",
    async (delivery) => {
      const slot = session()()(scope);
      slot.edit("Report");
      const receipt = { delivery, ...(delivery === "steered" ? { read: false } : {}) };
      const result = await slot.submit(slot.read(), build, async () =>
        AsyncResult.success({ sequence: 3, ...receipt }),
      );
      expect(result?.receipt).toEqual({ cleared: true, ...receipt });
      expect(slot.read().text).toBe("");
    },
  );

  it("isolates report notes by environment, source and parent across remounts", () => {
    const open = session();
    open()(scope).edit("Only for this parent");
    const sends = open();
    expect(sends(scope).read().text).toBe("Only for this parent");
    for (const alternate of [
      { ...scope, sourceThreadId: ThreadId.make("other-source") },
      { ...scope, targetThreadId: ThreadId.make("other-parent") },
      { ...scope, environmentId: ENV_REMOTE },
    ])
      expect(sends(alternate).read().text).toBe("");
  });

  it("accepts a delayed receipt without clearing a sibling or newer input", async () => {
    const sends = session()();
    const first = sends({ ...scope, form: "child" });
    const other = ThreadId.make("second");
    const second = sends({ ...scope, form: "child", targetThreadId: other });
    first.edit("first");
    const receipt = Promise.withResolvers<AtomCommandResult<void, never>>();
    const pending = first.submit(
      first.read(),
      () => build(targetThreadId, "first"),
      () => receipt.promise,
    );
    second.edit("second");
    expect(first.read().sending).toBe(true);
    expect(second.read().sending).toBe(false);
    first.edit("next version");
    receipt.resolve(AsyncResult.success(undefined));
    expect((await pending)?.cleared).toBe(false);
    expect(first.read().text).toBe("next version");
    expect(second.read().text).toBe("second");
    const next = await second.submit(
      second.read(),
      () => build(other, "second"),
      async () => AsyncResult.success(undefined),
    );
    expect(next?.cleared).toBe(true);
    expect(second.read().text).toBe("");
  });

  it("replays the exact command after an interrupted popup closes, including an offline retry", async () => {
    const open = session();
    const first = open()(scope);
    const original = build();
    const interrupted = AsyncResult.failure(Cause.interrupt(1));
    await first.submit(
      first.read(),
      () => original,
      async () => interrupted,
    );
    const reopened = open()(scope);
    expect(reopened.read().delivery.phase).toBe("unconfirmed");
    await reopened.submit(reopened.read(), build, async () =>
      AsyncResult.failure(Cause.fail(new Error("offline"))),
    );
    expect(reopened.read().delivery.phase).toBe("unconfirmed");
    const accepted = await reopened.submit(reopened.read(), build, async (sent) => {
      expect(sent).toEqual(original);
      return AsyncResult.success(undefined);
    });
    expect(accepted?.cleared).toBe(true);
    expect(open()(scope).read().delivery.phase).toBe("accepted");
  });

  it("keeps an unsent draft distinct from an unknown result or a rejection for another command", async () => {
    const open = session();
    const slot = open()(scope);
    slot.edit("unsent");
    const first = build();
    await slot.submit(
      slot.read(),
      () => first,
      async () => AsyncResult.failure(Cause.fail(new Error("not connected"))),
    );
    expect(open()(scope).read()).toMatchObject({ text: "unsent", delivery: { phase: "draft" } });
    const next = build();
    const unrelated = new OrchestrationV2DispatchCommandError({
      commandId: first.commandId,
      commandType: "message.dispatch",
      message: "stale receipt",
      cause: new Error("rejected"),
    });
    await slot.submit(
      slot.read(),
      () => next,
      async () => AsyncResult.failure(Cause.fail(unrelated)),
    );
    expect(open()(scope).read().delivery).toMatchObject({ phase: "unconfirmed", input: next });
    const outcome = await slot.submit(slot.read(), build, async (input) => {
      expect(input).toEqual(next);
      return AsyncResult.success(undefined);
    });
    expect(outcome?.cleared).toBe(true);
  });

  it("allocates new IDs on confirmed rejection or explicitly forgotten attempts", async () => {
    const open = session();
    const slot = open()(scope);
    const first = build();
    const failure = new OrchestrationV2DispatchCommandError({
      commandId: first.commandId,
      commandType: "message.dispatch",
      message: "rejected",
      cause: new Error("rejected"),
    });
    await slot.submit(
      slot.read(),
      () => first,
      async () => AsyncResult.failure(Cause.fail(failure)),
    );
    expect(open()(scope).read().delivery.phase).toBe("rejected");
    const next = build();
    await slot.submit(
      slot.read(),
      () => next,
      async (sent) => {
        expect(sent.commandId).not.toBe(first.commandId);
        expect(sent.message.messageId).not.toBe(first.message.messageId);
        return AsyncResult.failure(Cause.interrupt(1));
      },
    );
    slot.abandon(first.commandId);
    expect(slot.read().delivery.phase).toBe("unconfirmed");
    slot.abandon(next.commandId);
    expect(open()(scope).read().delivery.phase).toBe("abandoned");
  });

  it("links the forwarded response once and never splits an emoji in a summary", () => {
    const source = scopeThreadRef(ENV_LOCAL, sourceThreadId);
    const responseContext = responseContextRecord({
      citation: {
        version: 1,
        ...source,
        messageId: MessageId.make("reply"),
        text: "Done.",
        start: 0,
        end: 5,
        prefix: "",
        suffix: "",
      },
      itemId: TurnItemId.make("reply-item"),
      subagents: [],
    });
    const turn = buildCrossThreadStartTurnInput({
      target: makeThreadFixture({ id: targetThreadId, environmentId: ENV_LOCAL }),
      sourceRef: source,
      sourceTitle: "Source",
      bodyText: "Done.",
      responseContext,
    });
    expect(
      collectInlineContextIds(turn.message.text).filter((id) => id === responseContext.contextId),
    ).toHaveLength(1);
    expect(turn.message.context.records).toContainEqual(responseContext);
    expect(resolveCrossThreadReplyBody("a🚀b", { maxChars: 2 })).toEqual({
      bodyText: "a🚀…",
      fullLength: 3,
      isTruncated: true,
    });
    expect(resolveCrossThreadReplyBody("a🧑‍💻b", { maxChars: 2 }).bodyText).toBe("a…");
  });

  it("P2-R2-04: defaults long assistant replies (>1200 chars) to summary and supports full-text opt-in", () => {
    const shortReply = "Concise answer under limit.";
    expect(resolveCrossThreadReplyBody(shortReply)).toEqual({
      bodyText: shortReply,
      isTruncated: false,
      fullLength: shortReply.length,
    });

    const longReply = `${"Detailed analysis sentence. ".repeat(60)}Final line.`;
    expect(longReply.length).toBeGreaterThan(CROSS_THREAD_REPLY_SUMMARY_LIMIT);

    const summary = resolveCrossThreadReplyBody(longReply, { includeFullText: false });
    expect(summary.isTruncated).toBe(true);
    expect(summary.fullLength).toBe(longReply.length);
    expect(summary.bodyText.length).toBeLessThanOrEqual(CROSS_THREAD_REPLY_SUMMARY_LIMIT + 1);
    expect(summary.bodyText.endsWith("…")).toBe(true);

    const full = resolveCrossThreadReplyBody(longReply, { includeFullText: true });
    expect(full.isTruncated).toBe(false);
    expect(full.fullLength).toBe(longReply.length);
    expect(full.bodyText).toBe(longReply);
  });
});

describe("selectCrossThreadTargetGroups", () => {
  it("searches project and worktree paths, retains app-managed children and limits after grouping", () => {
    const other = ProjectId.make("other");
    const currentThreadId = ThreadId.make("current");
    const thread = (id: string, projectId = other) =>
      makeThreadFixture({
        id: ThreadId.make(id),
        environmentId: ENV_LOCAL,
        projectId,
        updatedAt: projectId === other ? "2026-06-01T00:00:00.000Z" : "2026-01-01T00:00:00.000Z",
      });
    const lineage = {
      rootThreadId: currentThreadId,
      parentThreadId: currentThreadId,
      relationshipToParent: "subagent" as const,
    };
    const native = thread("native");
    const app = thread("app");
    const managed = { ...app, lineage, source: { ...app.source, lineage } };
    const input = {
      environmentId: ENV_LOCAL,
      currentThreadId,
      currentAttachedParentThreadId: null,
      currentProjectId: PROJECT_ID,
      projects: [
        {
          id: other,
          environmentId: ENV_LOCAL,
          title: "Second workspace",
          workspaceRoot: "/repos/second",
        },
      ],
      threads: [
        {
          ...native,
          lineage,
          source: { ...native.source, creationSource: "provider" as const, lineage },
        },
        managed,
        { ...thread("worktree"), worktreePath: "/checkout/feature" },
        thread("local", PROJECT_ID),
        { ...thread("workflow"), lineage: { ...lineage, workflowStep: true } },
      ],
    };
    const grouped = (query: string) => selectCrossThreadTargetGroups({ ...input, query });
    expect(grouped("").currentProject.map((item) => item.id)).toEqual(["local"]);
    expect(grouped("").otherProjects.map((group) => group.threads.map((item) => item.id))).toEqual([
      ["app", "worktree"],
    ]);
    for (const query of ["SECOND workspace", "repos/second", "repos\\second"]) {
      expect(grouped(query).otherProjects[0]?.threads).toHaveLength(2);
    }
    expect(grouped("checkout/feature").otherProjects[0]?.threads.map((item) => item.id)).toEqual([
      "worktree",
    ]);
    expect(
      selectCrossThreadTargetGroups({ ...input, query: "", otherLimit: 1 }).currentProject,
    ).toHaveLength(1);
  });
  it("pins parent and children above searchable other recent sessions, excluding self/archived/other env", () => {
    const parent = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("parent"),
      title: "Parent Hub",
      updatedAt: "2026-03-01T10:00:00.000Z",
    });
    const current = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("current"),
      title: "Current Session",
      attachedParentThreadId: parent.id,
      updatedAt: "2026-03-01T11:00:00.000Z",
    });
    const child = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("child"),
      title: "Nested Child",
      attachedParentThreadId: current.id,
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    const peerNew = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("peer-new"),
      title: "API Refactor",
      updatedAt: "2026-03-01T13:00:00.000Z",
    });
    const peerOld = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("peer-old"),
      title: "Docs Polish",
      updatedAt: "2026-03-01T09:00:00.000Z",
    });
    const archived = makeThreadFixture({
      environmentId: ENV_LOCAL,
      projectId: PROJECT_ID,
      id: ThreadId.make("archived"),
      title: "Archived Thread",
      archivedAt: "2026-03-01T14:00:00.000Z",
    });
    const remote = makeThreadFixture({
      environmentId: ENV_REMOTE,
      projectId: PROJECT_ID,
      id: ThreadId.make("remote"),
      title: "Remote Thread",
    });

    const all = selectCrossThreadTargetGroups({
      threads: [parent, current, child, peerOld, peerNew, archived, remote],
      environmentId: ENV_LOCAL,
      currentThreadId: current.id,
      currentAttachedParentThreadId: parent.id,
      query: "",
    });
    expect(all.parent?.id).toBe(parent.id);
    expect(all.children.map((t) => t.id)).toEqual([child.id]);
    expect(all.currentProject.map((t) => t.id)).toEqual([peerNew.id, peerOld.id]);

    const filtered = selectCrossThreadTargetGroups({
      threads: [parent, current, child, peerOld, peerNew, archived, remote],
      environmentId: ENV_LOCAL,
      currentThreadId: current.id,
      currentAttachedParentThreadId: parent.id,
      query: "refactor",
    });
    expect(filtered.parent).toBeNull();
    expect(filtered.children).toEqual([]);
    expect(filtered.currentProject.map((t) => t.id)).toEqual([peerNew.id]);
  });
});
