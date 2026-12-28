import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { snapshotProjectDrafts } from "./projectDraftRemoval";

const environment = EnvironmentId.make("workspace");
const removed = scopeProjectRef(environment, ProjectId.make("removed"));
const scratch = scopeProjectRef(environment, ProjectId.make("scratch"));
const target = { project: scratch, logicalProjectKey: "scratch", scratch: true };
const state = () => useComposerDraftStore.getState();
function add(id: string, prompt: string) {
  const key = DraftId.make(id);
  state().setLogicalProjectDraftThreadId(id, removed, key);
  state().setPrompt(key, prompt);
  return key;
}

afterEach(() => {
  for (const id of Object.keys(state().draftThreadsByThreadKey))
    state().clearDraftThread(DraftId.make(id));
});

describe("confirmed project draft cleanup", () => {
  it("moves only captured, unchanged drafts and preserves the current scratch composer", () => {
    const keep = DraftId.make("scratch-existing");
    state().setLogicalProjectDraftThreadId("scratch", scratch, keep);
    state().setPrompt(keep, "untouched");
    const confirmed = add("confirmed", "move this");
    const edited = add("edited", "before");
    const started = add("started", "being sent");
    const promoted = add("promoted", "leaving");
    const snapshot = snapshotProjectDrafts(removed);
    expect(snapshot.count).toBe(4);
    const future = add("new", "arrived later");
    state().setPrompt(edited, "after");
    state().markDraftThreadPromoting(promoted);
    const gate = Promise.withResolvers<void>();
    state().clearComposerContent(started, { keepSavedUntil: gate.promise });
    try {
      snapshot.apply(target);
      expect(state().getDraftSession(confirmed)?.projectId).toBe(scratch.projectId);
      expect(state().getComposerDraft(confirmed)?.prompt).toBe("move this");
      expect(state().getDraftSessionByLogicalProjectKey("scratch")?.draftId).toBe(keep);
      expect(state().getComposerDraft(keep)?.prompt).toBe("untouched");
      expect(state().getComposerDraft(edited)?.prompt).toBe("after");
      expect(state().getComposerDraft(future)?.prompt).toBe("arrived later");
      expect(state().sendingDraftsByThreadKey[started]?.prompt).toBe("being sent");
      for (const id of [future, edited, started, promoted]) {
        expect(state().getDraftSession(id)?.projectId).toBe(removed.projectId);
      }
    } finally {
      gate.resolve();
    }
  });

  it("keeps populated drafts without a destination and refuses to clear an edited empty draft", () => {
    const id = add("edited-empty", "");
    const existing = add("stay", "keep me");
    const snapshot = snapshotProjectDrafts(removed);
    expect(snapshot.count).toBe(1);
    state().setPrompt(id, "new text");
    snapshot.apply();
    expect(state().getComposerDraft(id)?.prompt).toBe("new text");
    expect(state().getComposerDraft(existing)?.prompt).toBe("keep me");
  });

  it("keeps a recoverable local draft for a deleted thread even without Scratch", () => {
    const ref = scopeThreadRef(environment, ThreadId.make("offline-thread"));
    state().setPrompt(ref, "next message");
    const snapshot = snapshotProjectDrafts(removed, [ref]);
    snapshot.apply();
    const drafts = Object.keys(state().draftThreadsByThreadKey);
    expect(drafts).toHaveLength(1);
    const saved = DraftId.make(drafts[0]!);
    expect(state().getDraftSession(saved)?.projectId).toBe(removed.projectId);
    expect(state().getComposerDraft(saved)?.prompt).toBe("next message");
  });

  it("rescues an existing thread's unsent composer without touching a different environment", () => {
    const ref = scopeThreadRef(environment, ThreadId.make("sent-thread"));
    const other = scopeThreadRef(EnvironmentId.make("other"), ref.threadId);
    state().setPrompt(ref, "next message");
    state().setPrompt(other, "private to the other environment");
    try {
      const snapshot = snapshotProjectDrafts(removed, [ref, other]);
      expect(snapshot.count).toBe(1);
      snapshot.apply(target);
      const draft = state().getDraftSessionByLogicalProjectKey("scratch");
      expect(draft && state().getComposerDraft(draft.draftId)?.prompt).toBe("next message");
      expect(state().getComposerDraft(other)?.prompt).toBe("private to the other environment");
    } finally {
      state().clearComposerContent(ref);
      state().clearComposerContent(other);
    }
  });
});
