/* oxlint-disable effecttsgo/node-builtin-import -- Unit test exercises synchronous node:fs and node:sqlite restore hooks. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  decodeRemoteAccessKeyInput,
  getOrCreatePersistentRemoteClientId,
} from "../orchestration-v2/Adapters/RemoteCodexAppServerClient.ts";
import {
  applyPendingRemoteRestoreIfPresent,
  packTarGz,
  resolveRemoteSyncTarget,
  unpackTarGz,
} from "./RemoteSyncService.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("RemoteSyncService & Standard Multi-Device API Key", () => {
  it("packs and unpacks POSIX ustar .tar.gz archives cleanly and rejects path traversal", () => {
    const payload = packTarGz([
      { name: "statev2.sqlite", content: Buffer.from("hello-sqlite-bytes", "utf8") },
      { name: "manifest.json", content: Buffer.from('{"v":1}', "utf8") },
    ]);
    const files = unpackTarGz(payload);
    expect(files.get("statev2.sqlite")?.toString("utf8")).toBe("hello-sqlite-bytes");
    expect(files.get("manifest.json")?.toString("utf8")).toBe('{"v":1}');

    expect(() =>
      packTarGz([{ name: "../escape.txt", content: Buffer.from("x", "utf8") }]),
    ).toThrow(/Invalid tar entry name/i);
  });

  it("applies staged .pending-restore SQLite atomically on startup while backing up the old local DB", () => {
    const dir = makeTempDir("t3-sync-restore-");
    const dbPath = NodePath.join(dir, "statev2.sqlite");
    const pendingPath = `${dbPath}.pending-restore`;

    // Create original local DB with marker "old"
    const oldDb = new NodeSqlite.DatabaseSync(dbPath);
    oldDb.exec("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('old-local');");
    oldDb.close();

    // Create staged cloud DB with marker "restored-from-cloud"
    const newDb = new NodeSqlite.DatabaseSync(pendingPath);
    newDb.exec("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('restored-from-cloud');");
    newDb.close();

    NodeFS.writeFileSync(
      NodePath.join(dir, "restore-pending.json"),
      JSON.stringify({ snapshotId: "snap_123" }),
      "utf8",
    );

    const applied = applyPendingRemoteRestoreIfPresent(dbPath);
    expect(applied).toBe(true);
    expect(NodeFS.existsSync(pendingPath)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(dir, "restore-pending.json"))).toBe(false);

    // Live DB now has cloud data
    const liveDb = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const liveRow = liveDb.prepare("SELECT v FROM items").get() as { v: string };
    liveDb.close();
    expect(liveRow.v).toBe("restored-from-cloud");

    // Previous local DB was backed up automatically!
    const backups = NodeFS.readdirSync(dir).filter((f) => f.startsWith("statev2.sqlite.bak-pre-restore-"));
    expect(backups.length).toBe(1);
    const bakDb = new NodeSqlite.DatabaseSync(NodePath.join(dir, backups[0]!), { readOnly: true });
    const bakRow = bakDb.prepare("SELECT v FROM items").get() as { v: string };
    bakDb.close();
    expect(bakRow.v).toBe("old-local");
  });

  it("persists a stable per-machine clientId and decodes standard t3sk_ API keys", () => {
    const dir = makeTempDir("t3-client-id-");
    const id1 = getOrCreatePersistentRemoteClientId(dir);
    const id2 = getOrCreatePersistentRemoteClientId(dir);
    expect(id1).toBe(id2);
    expect(id1.length).toBeGreaterThan(6);

    const decoded = decodeRemoteAccessKeyInput("t3sk_abcdefghijklmnopqrstuvwxyz123456", "", dir);
    expect(decoded).toEqual({
      kind: "api-key",
      deviceId: id1,
      token: "t3sk_abcdefghijklmnopqrstuvwxyz123456",
    });
  });

  it("P1-04: resolveRemoteSyncTarget NEVER falls back to another Host when preferredInstanceId is disabled or missing", () => {
    const dir = makeTempDir("t3-multi-host-");
    const mockSettings = {
      providerInstances: {
        hostA: {
          driver: "codex",
          enabled: true,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://host-a.example.com:52018/ws",
            remotePairingToken: "t3sk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
        },
        hostB: {
          driver: "codex",
          enabled: false,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://host-b.example.com:52018/ws",
            remotePairingToken: "t3sk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          },
        },
        hostC: {
          driver: "claudeAgent",
          enabled: true,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://host-c.example.com:52018/ws",
            remotePairingToken: "t3sk_cccccccccccccccccccccccccccccccc",
          },
        },
      },
    } as unknown as Parameters<typeof resolveRemoteSyncTarget>[0];

    expect(resolveRemoteSyncTarget(mockSettings, dir)?.httpBaseUrl).toBe("https://host-a.example.com:52018");
    expect(resolveRemoteSyncTarget(mockSettings, dir, "hostC")?.httpBaseUrl).toBe("https://host-c.example.com:52018");
    expect(resolveRemoteSyncTarget(mockSettings, dir, "hostB")).toBeNull();
    expect(resolveRemoteSyncTarget(mockSettings, dir, "missingHost")).toBeNull();
  });
});
