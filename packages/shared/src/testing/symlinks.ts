// oxlint-disable effecttsgo/node-builtin-import -- Tests probe native link support before registering fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as HostProcess from "../HostProcess.ts";

function supportsLink(type: "file" | "junction") {
  let directory: string | undefined;
  try {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-symlink-probe-"));
    const target = NodePath.join(directory, "target");
    if (type === "junction") NodeFS.mkdirSync(target);
    NodeFS.symlinkSync(target, NodePath.join(directory, "link"), type);
    return true;
  } catch {
    return false;
  } finally {
    // Cleanup EPERM/EBUSY must not fail module initialization or decide symlink support.
    try {
      if (directory !== undefined) NodeFS.rmSync(directory, { recursive: true, force: true });
    } catch {}
  }
}

export const symlinksSupported = supportsLink("file");
export const directoryLinksSupported =
  symlinksSupported ||
  (HostProcess.Platform.defaultValue() === "win32" && supportsLink("junction"));

/** Windows directory junctions work without the privilege required for file symlinks. */
export function linkTestDirectory(
  fs: Pick<FileSystem.FileSystem, "symlink">,
  target: string,
  link: string,
) {
  return !symlinksSupported && directoryLinksSupported
    ? Effect.sync(() => NodeFS.symlinkSync(target, link, "junction"))
    : fs.symlink(target, link);
}
