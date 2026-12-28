import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProjectSettingsOverrides,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clearEnvironmentProjectProviderOverrides,
  clearProviderInstanceSaveLane,
  diffProviderInstancePatch,
  enqueueLegacyProjectProviderOverrideWrite,
  enqueueProviderInstancePatch,
  enqueueProviderInstancePatchDetailed,
  enqueueProviderInstanceRemoveBarrier,
  getOptimisticProviderInstance,
  providerInstanceSaveLaneKey,
  readEffectiveEnvironmentProjectOverrides,
  readEffectiveEnvironmentProviderInstances,
  reconcileEnvironmentProjectProviderOverrides,
  reconcileProviderInstanceServerSnapshot,
  trackEnvironmentProjectProviderOverrideWrite,
  type ProviderInstancePersistOutcome,
} from "./providerInstanceSaveQueue";
import { buildRemoteHostInstancePatch } from "./RemoteWorkspaceHostSection.logic";

const envId = EnvironmentId.make("env-test");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("providerInstanceSaveQueue (R19-P1-01 / R19-P1-02 / R19-P1-03)", () => {
  it("completes queued mode switch even after editor unmounts (R19-P1-01)", async () => {
    const id = ProviderInstanceId.make("claude-unmount");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: claudeDriver,
      enabled: true,
      config: { remoteExecutionMode: "local", autoCompactWindow: "200000" },
    };
    const submitted: ProviderInstanceConfig[] = [];
    const gateA = makeDeferred<ProviderInstancePersistOutcome>();
    const gateB = makeDeferred<ProviderInstancePersistOutcome>();

    const pA = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(base, {
        ...base,
        config: { remoteExecutionMode: "local", autoCompactWindow: "640000" },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateA.promise;
      },
    });
    const optimisticAfterA = getOptimisticProviderInstance(laneKey, base);
    const pB = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(optimisticAfterA, {
        ...optimisticAfterA,
        config: {
          ...(optimisticAfterA.config as Record<string, unknown>),
          remoteExecutionMode: "remote",
        },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateB.promise;
      },
    });

    // Editor unmounts right here (no component listener required); A finishes -> B still dispatches!
    gateA.resolve({ ok: true, confirmedInstance: submitted[0] });
    expect(await pA).toBe(true);
    expect(submitted).toHaveLength(2);
    expect((submitted[1]!.config as Record<string, unknown>).remoteExecutionMode).toBe("remote");
    expect((submitted[1]!.config as Record<string, unknown>).autoCompactWindow).toBe("640000");

    gateB.resolve({ ok: true, confirmedInstance: submitted[1] });
    expect(await pB).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("handles local -> remote -> local with ACK A -> ACK B -> stale Echo A -> C cleanly (R19-P1-02)", async () => {
    const id = ProviderInstanceId.make("claude-roundtrip");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const initial: ProviderInstanceConfig = {
      driver: claudeDriver,
      enabled: true,
      config: { remoteExecutionMode: "local", remoteWorkspaceUrl: "wss://one.invalid" },
    };
    const submitted: ProviderInstanceConfig[] = [];
    const gateA = makeDeferred<ProviderInstancePersistOutcome>();
    const gateB = makeDeferred<ProviderInstancePersistOutcome>();
    const gateC = makeDeferred<ProviderInstancePersistOutcome>();

    const pA = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: initial,
      patch: diffProviderInstancePatch(initial, {
        ...initial,
        config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://one.invalid" },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateA.promise;
      },
    });
    const optA = getOptimisticProviderInstance(laneKey, initial);
    const pB = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: initial,
      patch: diffProviderInstancePatch(optA, {
        ...optA,
        config: { remoteExecutionMode: "local", remoteWorkspaceUrl: "wss://one.invalid" },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateB.promise;
      },
    });

    // ACK A -> dispatches B
    gateA.resolve({ ok: true, confirmedInstance: submitted[0] });
    expect(await pA).toBe(true);
    // ACK B (returns to initial config!) before Echo A arrives
    gateB.resolve({ ok: true, confirmedInstance: submitted[1] });
    expect(await pB).toBe(true);

    // Late Echo A (remote) arrives -> must NOT revert optimistic state from local back to remote!
    reconcileProviderInstanceServerSnapshot(laneKey, {
      ...initial,
      config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://one.invalid" },
    });
    const optAfterEchoA = getOptimisticProviderInstance(laneKey, {
      ...initial,
      config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://one.invalid" },
    });
    expect((optAfterEchoA.config as Record<string, unknown>).remoteExecutionMode).toBe("local");

    // Edit C (autoCompactWindow = 700000) MUST submit with local!
    const pC = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: optAfterEchoA,
      patch: diffProviderInstancePatch(optAfterEchoA, {
        ...optAfterEchoA,
        config: {
          ...(optAfterEchoA.config as Record<string, unknown>),
          autoCompactWindow: "700000",
        },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateC.promise;
      },
    });
    expect((submitted[2]!.config as Record<string, unknown>).remoteExecutionMode).toBe("local");
    expect((submitted[2]!.config as Record<string, unknown>).autoCompactWindow).toBe("700000");

    gateC.resolve({ ok: true, confirmedInstance: submitted[2] });
    expect(await pC).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("serializes config edits with enabled, usageAccess, and displayName without clobbering (R19-P1-03)", async () => {
    const id = ProviderInstanceId.make("claude-interleave");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: claudeDriver,
      enabled: true,
      usageAccess: "allowed",
      displayName: "Original",
      config: { remoteExecutionMode: "local", autoCompactWindow: "200000" },
    };
    const submitted: ProviderInstanceConfig[] = [];
    const gates = [
      makeDeferred<ProviderInstancePersistOutcome>(),
      makeDeferred<ProviderInstancePersistOutcome>(),
      makeDeferred<ProviderInstancePersistOutcome>(),
    ];
    let idx = 0;
    const exec = (_prev: ProviderInstanceConfig, next: ProviderInstanceConfig) => {
      submitted.push(next);
      return gates[idx++]!.promise;
    };

    const p1 = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(base, {
        ...base,
        config: { remoteExecutionMode: "local", autoCompactWindow: "640000" },
      }),
      execute: exec,
    });
    const opt1 = getOptimisticProviderInstance(laneKey, base);
    const p2 = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(opt1, {
        ...opt1,
        config: {
          ...(opt1.config as Record<string, unknown>),
          remoteExecutionMode: "remote",
        },
      }),
      execute: exec,
    });
    const opt2 = getOptimisticProviderInstance(laneKey, base);
    const p3 = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(opt2, {
        ...opt2,
        enabled: false,
        usageAccess: "denied",
        displayName: "Renamed",
      }),
      execute: exec,
    });

    gates[0]!.resolve({ ok: true, confirmedInstance: submitted[0] });
    await p1;
    gates[1]!.resolve({ ok: true, confirmedInstance: submitted[1] });
    await p2;
    gates[2]!.resolve({ ok: true, confirmedInstance: submitted[2] });
    await p3;

    const finalSaved = submitted[2]!;
    expect(finalSaved.enabled).toBe(false);
    expect(finalSaved.usageAccess).toBe("denied");
    expect(finalSaved.displayName).toBe("Renamed");
    expect((finalSaved.config as Record<string, unknown>).remoteExecutionMode).toBe("remote");
    expect((finalSaved.config as Record<string, unknown>).autoCompactWindow).toBe("640000");
    clearProviderInstanceSaveLane(laneKey);
  });

  it("does not re-submit a failed in-flight mode toggle when dispatching queued edits", async () => {
    const id = ProviderInstanceId.make("claude-fail");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: claudeDriver,
      enabled: true,
      config: { remoteExecutionMode: "local", autoCompactWindow: "200000" },
    };
    const submitted: ProviderInstanceConfig[] = [];
    const gateA = makeDeferred<ProviderInstancePersistOutcome>();
    const gateB = makeDeferred<ProviderInstancePersistOutcome>();

    const pA = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(base, {
        ...base,
        config: { remoteExecutionMode: "remote", autoCompactWindow: "200000" },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateA.promise;
      },
    });
    const optA = getOptimisticProviderInstance(laneKey, base);
    const pB = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(optA, {
        ...optA,
        config: {
          ...(optA.config as Record<string, unknown>),
          autoCompactWindow: "700000",
        },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateB.promise;
      },
    });

    gateA.resolve({ ok: false });
    expect(await pA).toBe(false);
    expect((submitted[1]!.config as Record<string, unknown>).remoteExecutionMode).toBe("local");
    expect((submitted[1]!.config as Record<string, unknown>).autoCompactWindow).toBe("700000");
    gateB.resolve({ ok: true, confirmedInstance: submitted[1] });
    expect(await pB).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("applies explicit shared-host remote patch after in-flight local switch without clobbering usageAccess (R20-P1-01)", async () => {
    const id = ProviderInstanceId.make("codex-shared-host");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const initial: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      usageAccess: "denied",
      config: {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: "wss://host-a.invalid/ws",
        remotePairingToken: { valueRedacted: true },
        autoCompactWindow: "640000",
      },
    };
    const submitted: ProviderInstanceConfig[] = [];
    const gateLocal = makeDeferred<ProviderInstancePersistOutcome>();
    const gateHost = makeDeferred<ProviderInstancePersistOutcome>();

    // Step 1: Card switches remote -> local (still in-flight).
    const pLocal = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: initial,
      patch: diffProviderInstancePatch(initial, {
        ...initial,
        config: {
          ...(initial.config as Record<string, unknown>),
          remoteExecutionMode: "local",
        },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateLocal.promise;
      },
    });

    // Step 2: Shared host Apply submits explicit remote-only patch targeting Host B (no usageAccess / autoCompactWindow).
    const hostPatch = buildRemoteHostInstancePatch({
      enableRemote: true,
      normalizedWsUrl: "wss://host-b.invalid/ws",
      deviceId: "",
      accessKeyValue: "t3sk_new",
      preserveCredentials: true,
    });
    const pHost = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: initial,
      patch: hostPatch,
      execute: (_prev, next) => {
        submitted.push(next);
        return gateHost.promise;
      },
    });

    gateLocal.resolve({ ok: true, confirmedInstance: submitted[0] });
    expect(await pLocal).toBe(true);
    expect(submitted).toHaveLength(2);
    expect((submitted[1]!.config as Record<string, unknown>).remoteExecutionMode).toBe("remote");
    expect((submitted[1]!.config as Record<string, unknown>).remoteWorkspaceUrl).toBe(
      "wss://host-b.invalid/ws",
    );
    expect((submitted[1]!.config as Record<string, unknown>).autoCompactWindow).toBe("640000");
    expect(submitted[1]!.usageAccess).toBe("denied");

    gateHost.resolve({ ok: true, confirmedInstance: submitted[1] });
    expect(await pHost).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("serializes reset barrier so edits during in-flight reset apply onto clean defaults without resurrecting old fields (R20-P1-02)", async () => {
    const id = ProviderInstanceId.make("codex-reset-barrier");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    const codexDriver = ProviderDriverKind.make("codex");
    clearProviderInstanceSaveLane(laneKey);

    const initial: ProviderInstanceConfig = {
      driver: codexDriver,
      enabled: true,
      usageAccess: "allowed",
      config: {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: "wss://host-a.invalid/ws",
        autoCompactWindow: "200000",
      },
    };
    const submitted: ProviderInstanceConfig[] = [];
    const gateReset = makeDeferred<boolean>();
    const gateEdit = makeDeferred<ProviderInstancePersistOutcome>();

    // Start reset barrier (in-flight).
    const pReset = enqueueProviderInstanceRemoveBarrier({
      laneKey,
      driver: codexDriver,
      serverInstance: initial,
      mode: "reset",
      execute: () => gateReset.promise,
    });

    // Optimistic state immediately reflects default instance while reset is in flight.
    const optDuringReset = getOptimisticProviderInstance(laneKey, initial);
    expect(optDuringReset).toEqual({ driver: codexDriver });

    // Edit autoCompactWindow while reset is still in flight.
    const pEdit = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: initial,
      patch: diffProviderInstancePatch(optDuringReset, {
        ...optDuringReset,
        config: { autoCompactWindow: "710000" },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateEdit.promise;
      },
    });
    expect(submitted).toHaveLength(0);

    // Reset completes -> queued edit applies onto clean `{ driver: codex }` (no remote/usageAccess!).
    gateReset.resolve(true);
    expect(await pReset).toBe(true);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toEqual({
      driver: codexDriver,
      config: { autoCompactWindow: "710000" },
    });

    gateEdit.resolve({ ok: true, confirmedInstance: submitted[0] });
    expect(await pEdit).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("checks lane object identity so stale callbacks from a cleared lane cannot hijack a recreated lane (R20-P1-02)", async () => {
    const id = ProviderInstanceId.make("codex-identity");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    const codexDriver = ProviderDriverKind.make("codex");
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: codexDriver,
      enabled: true,
      config: { remoteExecutionMode: "local", autoCompactWindow: "200000" },
    };
    const staleGate = makeDeferred<ProviderInstancePersistOutcome>();
    const newGate1 = makeDeferred<ProviderInstancePersistOutcome>();
    const newGate2 = makeDeferred<ProviderInstancePersistOutcome>();
    const newSubmitted: ProviderInstanceConfig[] = [];

    const pStale = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(base, {
        ...base,
        config: { remoteExecutionMode: "remote", autoCompactWindow: "200000" },
      }),
      execute: () => staleGate.promise,
    });

    // Clear old lane (generation 0 deleted) and create a brand-new lane (also starts at generation 0).
    clearProviderInstanceSaveLane(laneKey);

    const pNew1 = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: { driver: codexDriver },
      patch: diffProviderInstancePatch(
        { driver: codexDriver },
        { driver: codexDriver, config: { autoCompactWindow: "710000" } },
      ),
      execute: (_prev, next) => {
        newSubmitted.push(next);
        return newGate1.promise;
      },
    });
    const optNew1 = getOptimisticProviderInstance(laneKey, { driver: codexDriver });
    const pNew2 = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: { driver: codexDriver },
      patch: diffProviderInstancePatch(optNew1, { ...optNew1, displayName: "Fresh" }),
      execute: (_prev, next) => {
        newSubmitted.push(next);
        return newGate2.promise;
      },
    });

    // Stale callback from old lane resolves -> must be ignored and NOT dispatch pNew2 early or poison latestConfirmed!
    staleGate.resolve({
      ok: true,
      confirmedInstance: {
        ...base,
        config: { remoteExecutionMode: "remote", autoCompactWindow: "200000" },
      },
    });
    expect(await pStale).toBe(false);
    expect(newSubmitted).toHaveLength(1);

    newGate1.resolve({ ok: true, confirmedInstance: newSubmitted[0] });
    expect(await pNew1).toBe(true);
    expect(newSubmitted).toHaveLength(2);
    expect(newSubmitted[1]).toEqual({
      driver: codexDriver,
      displayName: "Fresh",
      config: { autoCompactWindow: "710000" },
    });

    newGate2.resolve({ ok: true, confirmedInstance: newSubmitted[1] });
    expect(await pNew2).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("cancels trailing edits when a delete barrier succeeds (R20-P1-02)", async () => {
    const id = ProviderInstanceId.make("custom-delete");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: claudeDriver,
      enabled: true,
      displayName: "Custom",
    };
    const gateDelete = makeDeferred<boolean>();
    let editCalled = false;

    const pDelete = enqueueProviderInstanceRemoveBarrier({
      laneKey,
      driver: claudeDriver,
      serverInstance: base,
      mode: "delete",
      execute: () => gateDelete.promise,
    });
    const pTrailing = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(base, { ...base, displayName: "ShouldNotRun" }),
      execute: () => {
        editCalled = true;
        return Promise.resolve({ ok: true });
      },
    });

    gateDelete.resolve(true);
    expect(await pDelete).toBe(true);
    expect(await pTrailing).toBe(false);
    expect(editCalled).toBe(false);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("overlays in-flight remote switches in readEffectiveEnvironmentProviderInstances so Disconnect All never misses them (R21-P1-01)", async () => {
    const codexId = ProviderInstanceId.make("codex");
    const codexDriver = ProviderDriverKind.make("codex");
    const laneKey = providerInstanceSaveLaneKey(envId, codexId);
    clearProviderInstanceSaveLane(laneKey);

    const serverMap: Record<string, ProviderInstanceConfig> = {
      [codexId]: {
        driver: codexDriver,
        enabled: true,
        config: {
          remoteExecutionMode: "local",
          remoteWorkspaceUrl: "wss://host-a.invalid/ws",
          remotePairingToken: { valueRedacted: true },
        },
      },
    };
    const gateRemote = makeDeferred<ProviderInstancePersistOutcome>();
    const gateDisconnect = makeDeferred<ProviderInstancePersistOutcome>();
    const submitted: ProviderInstanceConfig[] = [];

    const pRemote = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: serverMap[codexId]!,
      patch: diffProviderInstancePatch(serverMap[codexId]!, {
        ...serverMap[codexId]!,
        config: {
          ...(serverMap[codexId]!.config as Record<string, unknown>),
          remoteExecutionMode: "remote",
        },
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateRemote.promise;
      },
    });

    // Server snapshot still says local, but effective map reflects the in-flight remote switch!
    const effective = readEffectiveEnvironmentProviderInstances(envId, serverMap);
    expect((effective[codexId]!.config as Record<string, unknown>).remoteExecutionMode).toBe(
      "remote",
    );

    // Enqueue disconnect patch synchronously right behind in-flight remote switch.
    const pDisconnect = enqueueProviderInstancePatch({
      laneKey,
      serverInstance: serverMap[codexId]!,
      patch: buildRemoteHostInstancePatch({
        enableRemote: false,
        normalizedWsUrl: "",
        deviceId: "",
        accessKeyValue: "",
        preserveCredentials: true,
      }),
      execute: (_prev, next) => {
        submitted.push(next);
        return gateDisconnect.promise;
      },
    });

    gateRemote.resolve({ ok: true, confirmedInstance: submitted[0] });
    expect(await pRemote).toBe(true);
    expect((submitted[1]!.config as Record<string, unknown>).remoteExecutionMode).toBe("local");
    gateDisconnect.resolve({ ok: true, confirmedInstance: submitted[1] });
    expect(await pDisconnect).toBe(true);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("returns 'superseded' instead of 'failed' when a disconnect patch is superseded by a succeeding delete or reset barrier (R22-P2-02)", async () => {
    const id = ProviderInstanceId.make("codex-extra-superseded");
    const codexDriver = ProviderDriverKind.make("codex");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: codexDriver,
      enabled: true,
      config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://host-a.invalid/ws" },
    };
    const gateDelete = makeDeferred<boolean>();

    const pDelete = enqueueProviderInstanceRemoveBarrier({
      laneKey,
      driver: codexDriver,
      serverInstance: base,
      mode: "delete",
      execute: () => gateDelete.promise,
    });
    const pDisconnect = enqueueProviderInstancePatchDetailed({
      laneKey,
      serverInstance: base,
      patch: buildRemoteHostInstancePatch({
        enableRemote: false,
        normalizedWsUrl: "",
        deviceId: "",
        accessKeyValue: "",
        disableInstance: true,
        preserveCredentials: true,
      }),
      execute: () => Promise.resolve({ ok: true }),
    });

    gateDelete.resolve(true);
    expect(await pDelete).toBe(true);
    expect(await pDisconnect).toBe("superseded");
    clearProviderInstanceSaveLane(laneKey);
  });

  it("coalesces duplicate pending delete/reset barriers so superseded disconnect patches never prematurely fail (R23-P2-02)", async () => {
    const id = ProviderInstanceId.make("codex-double-delete");
    const codexDriver = ProviderDriverKind.make("codex");
    const laneKey = providerInstanceSaveLaneKey(envId, id);
    clearProviderInstanceSaveLane(laneKey);

    const base: ProviderInstanceConfig = {
      driver: codexDriver,
      enabled: true,
      config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://host-a.invalid/ws" },
    };
    const gateInFlight = makeDeferred<ProviderInstancePersistOutcome>();
    const gateDelete = makeDeferred<boolean>();
    let deleteExecCount = 0;

    // 1) Slow in-flight config edit occupying the lane.
    const pSlow = enqueueProviderInstancePatchDetailed({
      laneKey,
      serverInstance: base,
      patch: diffProviderInstancePatch(base, {
        ...base,
        config: {
          ...(base.config as Record<string, unknown>),
          autoCompactWindow: "500000",
        },
      }),
      execute: () => gateInFlight.promise,
    });
    // 2) Queued disconnect patch behind it.
    const pDisconnect = enqueueProviderInstancePatchDetailed({
      laneKey,
      serverInstance: base,
      patch: buildRemoteHostInstancePatch({
        enableRemote: false,
        normalizedWsUrl: "",
        deviceId: "",
        accessKeyValue: "",
        disableInstance: true,
        preserveCredentials: true,
      }),
      execute: () => Promise.resolve({ ok: true }),
    });
    // 3) User confirms delete twice before the slow edit finishes.
    const pDelete1 = enqueueProviderInstanceRemoveBarrier({
      laneKey,
      driver: codexDriver,
      serverInstance: base,
      mode: "delete",
      execute: () => {
        deleteExecCount += 1;
        return gateDelete.promise;
      },
    });
    const pDelete2 = enqueueProviderInstanceRemoveBarrier({
      laneKey,
      driver: codexDriver,
      serverInstance: base,
      mode: "delete",
      execute: () => {
        deleteExecCount += 1;
        return gateDelete.promise;
      },
    });

    gateInFlight.resolve({ ok: true, confirmedInstance: base });
    expect(await pSlow).toBe("saved");
    gateDelete.resolve(true);
    expect(await pDelete1).toBe(true);
    expect(await pDelete2).toBe(true);
    expect(await pDisconnect).toBe("superseded");
    expect(deleteExecCount).toBe(1);
    clearProviderInstanceSaveLane(laneKey);
  });

  it("tracks in-flight and confirmed-pending-echo project enables and conditionally commits or skips disconnect (R23-P1-01)", async () => {
    const codexId = ProviderInstanceId.make("codex-proj-race");
    const codexDriver = ProviderDriverKind.make("codex");
    const laneKey = providerInstanceSaveLaneKey(envId, codexId);
    clearProviderInstanceSaveLane(laneKey);
    clearEnvironmentProjectProviderOverrides(envId);

    const base: ProviderInstanceConfig = {
      driver: codexDriver,
      enabled: false,
      config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://host-a.invalid/ws" },
    };

    // Case A: in-flight project enable SUCCEEDS -> conditional disconnect commits!
    const trackerOk = trackEnvironmentProjectProviderOverrideWrite({
      environmentId: envId,
      projectIds: ["proj-1"],
      instanceId: codexId,
      desiredEnabled: true,
      serverOverrides: {},
    });
    const effA = readEffectiveEnvironmentProjectOverrides(envId, {});
    expect(effA.effectiveOverrides["proj-1"]?.providerInstances?.[codexId]?.enabled).toBe(true);
    const pendingPromisesA = effA.pendingOnlyProjectEnablePromises.get(codexId);
    expect(pendingPromisesA?.length).toBe(1);

    let committedA = 0;
    const pDiscA = enqueueProviderInstancePatchDetailed({
      laneKey,
      serverInstance: base,
      patch: buildRemoteHostInstancePatch({
        enableRemote: false,
        normalizedWsUrl: "",
        deviceId: "",
        accessKeyValue: "",
        preserveCredentials: true,
      }),
      shouldCommit: async () => (await Promise.all(pendingPromisesA!)).some(Boolean),
      execute: (_prev, submitted) => {
        committedA += 1;
        return Promise.resolve({ ok: true, confirmedInstance: submitted });
      },
    });
    trackerOk.onSaved();
    expect(await pDiscA).toBe("saved");
    expect(committedA).toBe(1);

    // Before server echo arrives, confirmedPendingEcho still keeps project enable visible.
    const effAfterSave = readEffectiveEnvironmentProjectOverrides(envId, {});
    expect(effAfterSave.confirmedProjectEnabledIds.has(codexId)).toBe(true);
    expect(effAfterSave.pendingOnlyProjectEnablePromises.has(codexId)).toBe(false);

    // Server echo clears confirmedPendingEcho cleanly.
    reconcileEnvironmentProjectProviderOverrides(envId, {
      "proj-1": { providerInstances: { [codexId]: { enabled: true } } },
    });

    // Case B: in-flight project enable FAILS -> conditional disconnect skips write & preserves disabled config!
    const otherId = ProviderInstanceId.make("codex-proj-fail");
    const otherLaneKey = providerInstanceSaveLaneKey(envId, otherId);
    clearProviderInstanceSaveLane(otherLaneKey);
    const trackerFail = trackEnvironmentProjectProviderOverrideWrite({
      environmentId: envId,
      projectIds: ["proj-2"],
      instanceId: otherId,
      desiredEnabled: true,
      serverOverrides: {},
    });
    const effB = readEffectiveEnvironmentProjectOverrides(envId, {});
    const pendingPromisesB = effB.pendingOnlyProjectEnablePromises.get(otherId)!;

    let committedB = 0;
    const pDiscB = enqueueProviderInstancePatchDetailed({
      laneKey: otherLaneKey,
      serverInstance: base,
      patch: buildRemoteHostInstancePatch({
        enableRemote: false,
        normalizedWsUrl: "",
        deviceId: "",
        accessKeyValue: "",
        preserveCredentials: true,
      }),
      shouldCommit: async () => (await Promise.all(pendingPromisesB)).some(Boolean),
      execute: () => {
        committedB += 1;
        return Promise.resolve({ ok: true });
      },
    });
    trackerFail.onFailed();
    expect(await pDiscB).toBe("saved");
    expect(committedB).toBe(0);

    clearProviderInstanceSaveLane(laneKey);
    clearProviderInstanceSaveLane(otherLaneKey);
    clearEnvironmentProjectProviderOverrides(envId);
  });

  it("serializes legacy project provider overrides from confirmed state only across disable, reset, and failure (R27-P1-02)", () => {
    const legacyEnv = EnvironmentId.make("env-legacy-proj");
    const projectId = ProjectId.make("proj-legacy");
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    clearEnvironmentProjectProviderOverrides(legacyEnv);

    // 1) Disable Codex -> Enable Claude while Codex disable is still in-flight (server still holds codex: true)
    let serverOverrides: Record<string, ProjectSettingsOverrides> = {
      [projectId]: { providerInstances: { [codexId]: { enabled: true } } },
    };
    const dispatches: Array<{
      base: Readonly<Record<string, ProjectSettingsOverrides | undefined>>;
      callbacks: { readonly onSaved: () => void; readonly onFailed: () => void };
    }> = [];

    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: false,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: claudeId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });

    // Only first write is dispatched immediately.
    expect(dispatches.length).toBe(1);
    dispatches[0]!.callbacks.onSaved();
    // Second write sees codex: false in confirmedBase even before server echo arrives!
    expect(dispatches.length).toBe(2);
    expect(dispatches[1]!.base[projectId]?.providerInstances?.[codexId]?.enabled).toBe(false);
    dispatches[1]!.callbacks.onSaved();

    // 2) Reset Codex (undefined) -> Enable Claude: codex must be deleted from confirmedBase!
    clearEnvironmentProjectProviderOverrides(legacyEnv);
    dispatches.length = 0;
    serverOverrides = {
      [projectId]: { providerInstances: { [codexId]: { enabled: true } } },
    };
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: undefined,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: claudeId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    dispatches[0]!.callbacks.onSaved();
    expect(dispatches.length).toBe(2);
    expect(dispatches[1]!.base[projectId]?.providerInstances?.[codexId]).toBeUndefined();
    dispatches[1]!.callbacks.onSaved();

    // 3) Enable Codex FAILS -> Enable Claude succeeds: failed codex write MUST NOT be resubmitted!
    clearEnvironmentProjectProviderOverrides(legacyEnv);
    dispatches.length = 0;
    serverOverrides = {};
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: claudeId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    dispatches[0]!.callbacks.onFailed();
    expect(dispatches.length).toBe(2);
    expect(dispatches[1]!.base[projectId]?.providerInstances?.[codexId]).toBeUndefined();
    dispatches[1]!.callbacks.onSaved();

    clearEnvironmentProjectProviderOverrides(legacyEnv);
  });

  it("consumes stale intermediate echoes in FIFO order without reverting subsequent confirmed resets on legacy servers (R28-P1-03)", () => {
    const legacyEnv = EnvironmentId.make("env-legacy-fifo");
    const projectId = ProjectId.make("proj-fifo");
    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    clearEnvironmentProjectProviderOverrides(legacyEnv);

    // Scenario A: Device Codex off, project explicitly false -> Enable (true) -> Reset (undefined) -> Echo(true) arrives late -> Enable Claude.
    let serverOverrides: Record<string, ProjectSettingsOverrides> = {
      [projectId]: { providerInstances: { [codexId]: { enabled: false } } },
    };
    const dispatches: Array<{
      base: Readonly<Record<string, ProjectSettingsOverrides | undefined>>;
      callbacks: { readonly onSaved: () => void; readonly onFailed: () => void };
    }> = [];

    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: undefined,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });

    // Both writes ACK before any stream echo arrives.
    dispatches[0]!.callbacks.onSaved();
    expect(dispatches.length).toBe(2);
    expect(dispatches[1]!.base[projectId]?.providerInstances?.[codexId]?.enabled).toBe(true);
    dispatches[1]!.callbacks.onSaved();

    // Unrelated snapshot repeating old `false` MUST NOT clear pending echoes.
    reconcileEnvironmentProjectProviderOverrides(legacyEnv, serverOverrides);

    // Late Echo 1 (`true`) arrives: MUST consume only `true` and preserve confirmed `undefined` reset!
    serverOverrides = {
      [projectId]: { providerInstances: { [codexId]: { enabled: true } } },
    };
    reconcileEnvironmentProjectProviderOverrides(legacyEnv, serverOverrides);

    // Next edit (Enable Claude) MUST see codex reset (`undefined`), NOT stale `true`!
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: claudeId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    expect(dispatches.length).toBe(3);
    expect(dispatches[2]!.base[projectId]?.providerInstances?.[codexId]).toBeUndefined();
    dispatches[2]!.callbacks.onSaved();

    // Echo 2 (`undefined`) arrives and clears the remaining confirmed entry cleanly.
    serverOverrides = {
      [projectId]: { providerInstances: { [claudeId]: { enabled: true } } },
    };
    reconcileEnvironmentProjectProviderOverrides(legacyEnv, serverOverrides);

    // Scenario B: Mirror check for false -> reset (undefined) when late Echo(false) arrives before Echo(undefined).
    clearEnvironmentProjectProviderOverrides(legacyEnv);
    dispatches.length = 0;
    serverOverrides = {
      [projectId]: { providerInstances: { [codexId]: { enabled: true } } },
    };
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: false,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: undefined,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    dispatches[0]!.callbacks.onSaved();
    dispatches[1]!.callbacks.onSaved();

    serverOverrides = {
      [projectId]: { providerInstances: { [codexId]: { enabled: false } } },
    };
    reconcileEnvironmentProjectProviderOverrides(legacyEnv, serverOverrides);

    enqueueLegacyProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: claudeId,
      desiredEnabled: true,
      readLatestServerOverrides: () => serverOverrides,
      dispatch: (base, callbacks) => dispatches.push({ base, callbacks }),
    });
    expect(dispatches.length).toBe(3);
    expect(dispatches[2]!.base[projectId]?.providerInstances?.[codexId]).toBeUndefined();
    dispatches[2]!.callbacks.onSaved();

    // Scenario C: Tracked project overrides also preserve FIFO echoes across true -> undefined.
    const t1 = trackEnvironmentProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: true,
      serverOverrides: { [projectId]: { providerInstances: { [codexId]: { enabled: false } } } },
    });
    t1.onSaved();
    const t2 = trackEnvironmentProjectProviderOverrideWrite({
      environmentId: legacyEnv,
      projectIds: [projectId],
      instanceId: codexId,
      desiredEnabled: undefined,
      serverOverrides: { [projectId]: { providerInstances: { [codexId]: { enabled: false } } } },
    });
    t2.onSaved();
    reconcileEnvironmentProjectProviderOverrides(legacyEnv, {
      [projectId]: { providerInstances: { [codexId]: { enabled: true } } },
    });
    const effAfterLateEcho = readEffectiveEnvironmentProjectOverrides(legacyEnv, {
      [projectId]: { providerInstances: { [codexId]: { enabled: true } } },
    });
    expect(effAfterLateEcho.confirmedProjectEnabledIds.has(codexId)).toBe(false);
    expect(
      effAfterLateEcho.effectiveOverrides[projectId]?.providerInstances?.[codexId]?.enabled,
    ).toBeUndefined();

    clearEnvironmentProjectProviderOverrides(legacyEnv);
  });
});
