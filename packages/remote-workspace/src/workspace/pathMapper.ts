import * as fs from "node:fs";
import * as path from "node:path";

export interface AuthorizedRoot {
  /** "." for primary workspace root, or "@<alias>" for explicitly approved extra root */
  id: string;
  /** Canonical real absolute path on the local client OS */
  realPath: string;
  /** Original display path on the local client OS */
  displayPath: string;
  readOnly: boolean;
}

export interface ResolvedWorkspacePath {
  root: AuthorizedRoot;
  /** True when the resolved real path lies inside the primary workspace or an explicitly registered extra root */
  isInsideWorkspace: boolean;
  /** Canonical POSIX relative path inside the root ("" for root itself, no leading slash) */
  relativePosix: string;
  /** Protocol-level virtual path ("." or "src/app.ts" or "@extra/foo.txt" or "C:/workspace/example.txt" for full-disk paths) */
  virtualPath: string;
  /** Native OS absolute path for local display & standard APIs (on-disk realpath casing) */
  nativePath: string;
  /** Native OS path preserving the caller's requested leaf casing (for Windows case-only rename) */
  requestedNativePath: string;
  /** Native OS path safe for long paths on Windows (\\?\...) */
  ioPath: string;
  /** Normalized canonical key for in-process file locking */
  canonicalKey: string;
}

export class WorkspacePathError extends Error {
  readonly code: "PATH_DENIED" | "PATH_INVALID";
  constructor(code: "PATH_DENIED" | "PATH_INVALID", message: string) {
    const hint =
      code === "PATH_DENIED"
        ? " Check workspace_info for registered roots and choose a permitted relative path."
        : " Use a valid workspace-relative path, for example src/file.txt.";
    super(message + hint);
    this.name = "WorkspacePathError";
    this.code = code;
  }
}

// Includes superscript COM¹/²/³ and LPT¹/²/³ per Microsoft Win32 Naming Files spec
const WINDOWS_RESERVED_BASENAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "COM\u00b9",
  "COM\u00b2",
  "COM\u00b3",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
  "LPT\u00b9",
  "LPT\u00b2",
  "LPT\u00b3",
]);

const WINDOWS_ILLEGAL_SEGMENT_CHARS = /[<>:"|?*\x00-\x1f]/;
const POSIX_ILLEGAL_SEGMENT_CHARS = /[\x00]/;

export function toLongWindowsPath(nativeAbsPath: string): string {
  if (process.platform !== "win32") return nativeAbsPath;
  if (nativeAbsPath.startsWith("\\\\?\\")) return nativeAbsPath;
  if (nativeAbsPath.length < 240) return nativeAbsPath;
  if (nativeAbsPath.startsWith("\\\\")) {
    return `\\\\?\\UNC\\${nativeAbsPath.slice(2)}`;
  }
  return `\\\\?\\${nativeAbsPath}`;
}

export function stripLongWindowsPath(p: string): string {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

/**
 * Converts a Git Bash / MSYS2 POSIX drive path like `/d/foo/bar` to `D:\foo\bar` on win32.
 */
export function convertMsysPathToWindows(input: string): string | null {
  const m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(input);
  if (!m) return null;
  const drive = m[1]!.toUpperCase();
  const rest = (m[2] ?? "").replaceAll("/", "\\");
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

/**
 * Converts a Windows path like `D:\foo\bar` into Git Bash POSIX path `/d/foo/bar`.
 */
export function toGitBashPosixPath(winAbsPath: string): string {
  const cleaned = stripLongWindowsPath(winAbsPath).replaceAll("\\", "/");
  const m = /^([a-zA-Z]):(?:\/(.*))?$/.exec(cleaned);
  if (!m) return cleaned;
  const drive = m[1]!.toLowerCase();
  const rest = m[2] ?? "";
  return rest ? `/${drive}/${rest}` : `/${drive}`;
}

function normalizeForComparison(absPath: string, caseInsensitive: boolean): string {
  const cleaned = stripLongWindowsPath(path.resolve(absPath)).replace(/[\\/]+$/, "");
  const withRoot = cleaned === "" && process.platform !== "win32" ? "/" : cleaned;
  return caseInsensitive ? withRoot.toLowerCase() : withRoot;
}

function isInsideRoot(
  candidateAbs: string,
  rootRealAbs: string,
  caseInsensitive: boolean,
): boolean {
  const c = normalizeForComparison(candidateAbs, caseInsensitive);
  const r = normalizeForComparison(rootRealAbs, caseInsensitive);
  if (c === r) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = r.endsWith(sep) ? r : r + sep;
  return c.startsWith(prefix);
}

/**
 * Resolves the deepest existing ancestor via realpathSync, then appends the remaining
 * non-existent segments. Defeats symlinks and Windows directory junctions pointing
 * outside the authorized root even for files that do not yet exist.
 */
function resolveRealPathWithMissingTail(absPath: string): {
  realPath: string;
  canonicalized: boolean;
} {
  const normalized = path.resolve(absPath);
  const missingSegments: string[] = [];
  let cursor = normalized;

  while (true) {
    try {
      const realCursor = stripLongWindowsPath(fs.realpathSync.native(toLongWindowsPath(cursor)));
      if (missingSegments.length === 0) return { realPath: realCursor, canonicalized: true };
      return {
        realPath: path.join(realCursor, ...missingSegments.reverse()),
        canonicalized: true,
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // Handle unreadable Windows junctions (e.g. C:\Documents and Settings) without crashing resolution,
      // but mark canonicalized=false so callers NEVER treat an unverified path as inside workspace! (Fixes P0-03!)
      if (code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        const fallback =
          missingSegments.length === 0 ? cursor : path.join(cursor, ...missingSegments.reverse());
        return { realPath: fallback, canonicalized: false };
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return { realPath: normalized, canonicalized: false };
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

const PROTECTED_WINDOWS_SYSTEM_DIRS = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "$recycle.bin",
  "system volume information",
  "users",
]);

const PROTECTED_POSIX_SYSTEM_DIRS = new Set([
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/proc",
  "/root",
  "/sbin",
  "/sys",
  "/usr",
  "/var",
]);

/**
 * Prevents accidental delete/move of drive roots (C:\, D:\, /) or top-level OS system directories.
 */
export function isProtectedSystemOrDriveRoot(
  nativeAbsPath: string,
  targetPlatform: NodeJS.Platform = process.platform,
): boolean {
  let cleaned = stripLongWindowsPath(path.resolve(nativeAbsPath));
  // Defeat Windows 8.3 short-name aliases (e.g. PROGRA~1) on existing non-symlink directories (Fixes P1-01!)
  if (targetPlatform === process.platform) {
    try {
      const lst = fs.lstatSync(toLongWindowsPath(cleaned));
      if (!lst.isSymbolicLink()) {
        cleaned = stripLongWindowsPath(fs.realpathSync.native(toLongWindowsPath(cleaned)));
      }
    } catch {
      // ignore if path does not exist or cannot be stated
    }
  }
  const parsed = path.parse(cleaned);
  const rootNoSlash = parsed.root.replace(/[\\/]+$/, "");
  const cleanedNoSlash = cleaned.replace(/[\\/]+$/, "");
  if (cleanedNoSlash === rootNoSlash || cleaned === parsed.root) {
    return true;
  }
  if (targetPlatform === "win32") {
    const rel = cleaned.slice(parsed.root.length).replace(/[\\/]+$/, "");
    if (!rel.includes("\\") && !rel.includes("/")) {
      return PROTECTED_WINDOWS_SYSTEM_DIRS.has(rel.toLowerCase());
    }
    return false;
  }
  return PROTECTED_POSIX_SYSTEM_DIRS.has(cleanedNoSlash || "/");
}

function toExternalVirtualPath(nativeAbsPath: string): string {
  const cleaned = stripLongWindowsPath(path.resolve(nativeAbsPath)).replaceAll("\\", "/");
  return cleaned.length > 3 ? cleaned.replace(/\/+$/, "") : cleaned;
}

function makeExternalRoot(nativeAbsPath: string): AuthorizedRoot {
  const fsRoot = path.parse(path.resolve(nativeAbsPath)).root || "/";
  return {
    id: "@external",
    realPath: fsRoot,
    displayPath: fsRoot,
    readOnly: false,
  };
}

export function validatePathSegmentsForPlatform(
  segments: ReadonlyArray<string>,
  targetPlatform: NodeJS.Platform = process.platform,
): void {
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new WorkspacePathError("PATH_INVALID", `Disallowed path segment: "${seg}"`);
    }
    if (targetPlatform === "win32") {
      if (WINDOWS_ILLEGAL_SEGMENT_CHARS.test(seg)) {
        throw new WorkspacePathError(
          "PATH_INVALID",
          `Segment contains characters illegal on Windows (including ADS/colon or control chars): "${seg}"`,
        );
      }
      if (seg.endsWith(" ") || seg.endsWith(".")) {
        throw new WorkspacePathError(
          "PATH_INVALID",
          `Segment cannot end with space or dot on Windows: "${seg}"`,
        );
      }
      const baseName = seg.split(".")[0]?.toUpperCase() ?? "";
      if (WINDOWS_RESERVED_BASENAMES.has(baseName)) {
        throw new WorkspacePathError(
          "PATH_INVALID",
          `Segment uses reserved Windows device name: "${seg}"`,
        );
      }
    } else {
      if (POSIX_ILLEGAL_SEGMENT_CHARS.test(seg)) {
        throw new WorkspacePathError("PATH_INVALID", `Segment contains NUL byte`);
      }
    }
  }
}

export class WorkspacePathMapper {
  private readonly roots: Map<string, AuthorizedRoot> = new Map();
  private readonly primaryRoot: AuthorizedRoot;
  private readonly caseInsensitive: boolean;
  private readonly platform: NodeJS.Platform;
  private allowFullFilesystem: boolean;

  constructor(
    primaryDir: string,
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>,
    opts?: { platform?: NodeJS.Platform; allowFullFilesystem?: boolean },
  ) {
    this.platform = opts?.platform ?? process.platform;
    this.caseInsensitive = this.platform === "win32" || this.platform === "darwin";
    this.allowFullFilesystem = Boolean(opts?.allowFullFilesystem);

    const primaryReal = stripLongWindowsPath(fs.realpathSync.native(path.resolve(primaryDir)));
    this.primaryRoot = {
      id: ".",
      realPath: primaryReal,
      displayPath: path.resolve(primaryDir),
      readOnly: false,
    };
    this.roots.set(".", this.primaryRoot);

    for (const extra of extraRoots ?? []) {
      if (!extra.id.startsWith("@") || extra.id.length < 2 || extra.id.includes("/")) {
        throw new WorkspacePathError(
          "PATH_INVALID",
          `Extra root id must look like "@alias", got "${extra.id}"`,
        );
      }
      const real = stripLongWindowsPath(fs.realpathSync.native(path.resolve(extra.dir)));
      this.roots.set(extra.id, {
        id: extra.id,
        realPath: real,
        displayPath: path.resolve(extra.dir),
        readOnly: Boolean(extra.readOnly),
      });
    }
  }

  getPrimaryRoot(): AuthorizedRoot {
    return this.primaryRoot;
  }

  listRoots(): AuthorizedRoot[] {
    return [...this.roots.values()];
  }

  isFullFilesystemAllowed(): boolean {
    return this.allowFullFilesystem;
  }

  setAllowFullFilesystem(allow: boolean): void {
    this.allowFullFilesystem = allow;
  }

  /**
   * Resolves input path inside authorized roots — or across the full local filesystem when
   * `allowFullFilesystem` is enabled (marking `isInsideWorkspace: false` so the bridge approval gate
   * enforces mode-appropriate prompts for outside-workspace paths).
   * Enforces strictest-wins read-only checks across ALL matching roots.
   */
  resolve(
    inputPath: string | undefined,
    opts?: { requireWritable?: boolean },
  ): ResolvedWorkspacePath {
    const raw = inputPath === undefined || inputPath === "" ? "." : inputPath;
    const parsed = this.parseRootAndSegments(raw);

    if (parsed.externalAbs !== undefined) {
      const { realPath: realCandidate, canonicalized } = resolveRealPathWithMissingTail(
        parsed.externalAbs,
      );
      const matched = canonicalized ? this.matchAuthorizedRoot(realCandidate) : null;
      if (matched) {
        return this.buildInsideResolved(matched, realCandidate, parsed.leafName, opts);
      }
      const extRoot = makeExternalRoot(realCandidate);
      const rel = path.relative(extRoot.realPath, realCandidate).replaceAll("\\", "/");
      const requestedNativePath = parsed.leafName
        ? path.join(path.dirname(realCandidate), parsed.leafName)
        : realCandidate;
      return {
        root: extRoot,
        isInsideWorkspace: false,
        relativePosix: rel === "" || rel === "." ? "" : rel,
        virtualPath: toExternalVirtualPath(realCandidate),
        nativePath: realCandidate,
        requestedNativePath,
        ioPath: toLongWindowsPath(realCandidate),
        canonicalKey: normalizeForComparison(realCandidate, this.caseInsensitive),
      };
    }

    const { targetRoot, segments } = parsed;
    const candidateNative =
      segments.length === 0 ? targetRoot.realPath : path.join(targetRoot.realPath, ...segments);

    const { realPath: realCandidate, canonicalized } =
      resolveRealPathWithMissingTail(candidateNative);
    if (!canonicalized || !isInsideRoot(realCandidate, targetRoot.realPath, this.caseInsensitive)) {
      const matched = canonicalized ? this.matchAuthorizedRoot(realCandidate) : null;
      if (matched && this.allowFullFilesystem) {
        return this.buildInsideResolved(
          matched,
          realCandidate,
          segments.length > 0 ? segments[segments.length - 1] : undefined,
          opts,
        );
      }
      if (!this.allowFullFilesystem) {
        throw new WorkspacePathError(
          "PATH_DENIED",
          !canonicalized
            ? `Cannot verify canonical path inside workspace: "${inputPath}"`
            : `Resolved path escapes workspace root via symlink or junction: "${inputPath}"`,
        );
      }
      const extRoot = makeExternalRoot(realCandidate);
      const rel = path.relative(extRoot.realPath, realCandidate).replaceAll("\\", "/");
      const requestedNativePath =
        segments.length > 0
          ? path.join(path.dirname(realCandidate), segments[segments.length - 1]!)
          : realCandidate;
      return {
        root: extRoot,
        isInsideWorkspace: false,
        relativePosix: rel === "" || rel === "." ? "" : rel,
        virtualPath: toExternalVirtualPath(realCandidate),
        nativePath: realCandidate,
        requestedNativePath,
        ioPath: toLongWindowsPath(realCandidate),
        canonicalKey: normalizeForComparison(realCandidate, this.caseInsensitive),
      };
    }

    return this.buildInsideResolved(
      targetRoot,
      realCandidate,
      segments.length > 0 ? segments[segments.length - 1] : undefined,
      opts,
    );
  }

  private buildInsideResolved(
    targetRoot: AuthorizedRoot,
    realCandidate: string,
    requestedLeaf: string | undefined,
    opts?: { requireWritable?: boolean },
  ): ResolvedWorkspacePath {
    // STRICTEST-WINS: Check ALL authorized roots containing realCandidate!
    if (opts?.requireWritable) {
      for (const root of this.roots.values()) {
        if (root.readOnly && isInsideRoot(realCandidate, root.realPath, this.caseInsensitive)) {
          throw new WorkspacePathError(
            "PATH_DENIED",
            `Path lies inside read-only authorized root "${root.id}": "${realCandidate}"`,
          );
        }
      }
    }

    const finalRel = path.relative(targetRoot.realPath, realCandidate).replaceAll("\\", "/");
    const relativePosix = finalRel === "" || finalRel === "." ? "" : finalRel;
    const virtualPath =
      targetRoot.id === "."
        ? relativePosix === ""
          ? "."
          : relativePosix
        : relativePosix === ""
          ? targetRoot.id
          : `${targetRoot.id}/${relativePosix}`;

    const requestedNativePath =
      requestedLeaf !== undefined
        ? path.join(path.dirname(realCandidate), requestedLeaf)
        : realCandidate;

    return {
      root: targetRoot,
      isInsideWorkspace: true,
      relativePosix,
      virtualPath,
      nativePath: realCandidate,
      requestedNativePath,
      ioPath: toLongWindowsPath(realCandidate),
      canonicalKey: normalizeForComparison(realCandidate, this.caseInsensitive),
    };
  }

  private parseRootAndSegments(inputPath: string): {
    targetRoot: AuthorizedRoot;
    segments: string[];
    externalAbs?: string;
    leafName?: string;
  } {
    if (typeof inputPath !== "string") {
      throw new WorkspacePathError("PATH_INVALID", "Path must be a string");
    }
    const raw = inputPath;
    if (raw.includes("\0")) {
      throw new WorkspacePathError("PATH_INVALID", "Path contains null byte");
    }
    if (raw.trim() === "") {
      throw new WorkspacePathError("PATH_INVALID", "Path cannot be empty");
    }
    const normalizedSlashes = raw.replaceAll("\\", "/");
    // Normalize slashes FIRST so mixed-slash UNC / Win32 device paths (\/server, //./, \\?\) are all rejected! (Fixes P1-01!)
    if (normalizedSlashes.startsWith("//")) {
      throw new WorkspacePathError("PATH_DENIED", `UNC/device path is disallowed: "${raw}"`);
    }
    let targetRoot = this.primaryRoot;
    let relCandidate = "";

    const handleAbsoluteNative = (
      absNative: string,
    ): {
      targetRoot: AuthorizedRoot;
      segments: string[];
      externalAbs?: string;
      leafName?: string;
    } => {
      const matched = this.matchAuthorizedRoot(absNative);
      if (matched) {
        const rel = path.relative(matched.realPath, absNative).replaceAll("\\", "/");
        const parts = rel === "" || rel === "." ? [] : rel.split("/").filter(Boolean);
        validatePathSegmentsForPlatform(parts, this.platform);
        return { targetRoot: matched, segments: parts };
      }
      if (!this.allowFullFilesystem) {
        throw new WorkspacePathError(
          "PATH_DENIED",
          `Absolute path is outside authorized workspace roots: "${raw}". To allow access outside the current project directory, switch "Local filesystem access" to "Follow thread access mode" in T3 Code Settings -> Providers -> Remote Workspace Host.`,
        );
      }
      const parsedFs = path.parse(absNative);
      const afterRoot = absNative.slice(parsedFs.root.length).replaceAll("\\", "/");
      const extSegments = afterRoot === "" ? [] : afterRoot.split("/").filter(Boolean);
      validatePathSegmentsForPlatform(extSegments, this.platform);
      const leafName = extSegments.at(-1);
      return {
        targetRoot: makeExternalRoot(absNative),
        segments: extSegments,
        externalAbs: absNative,
        ...(leafName !== undefined ? { leafName } : {}),
      };
    };

    if (normalizedSlashes.startsWith("@")) {
      const slashIdx = normalizedSlashes.indexOf("/");
      const alias = slashIdx === -1 ? normalizedSlashes : normalizedSlashes.slice(0, slashIdx);
      const found = this.roots.get(alias);
      if (found) {
        targetRoot = found;
        relCandidate = slashIdx === -1 ? "" : normalizedSlashes.slice(slashIdx + 1);
      } else {
        relCandidate = normalizedSlashes;
      }
    } else if (normalizedSlashes === "/workspace" || normalizedSlashes.startsWith("/workspace/")) {
      relCandidate =
        normalizedSlashes === "/workspace" ? "" : normalizedSlashes.slice("/workspace/".length);
    } else if (this.platform === "win32" && /^\/[a-zA-Z](?:\/|$)/.test(normalizedSlashes)) {
      const converted = convertMsysPathToWindows(normalizedSlashes);
      if (!converted) {
        throw new WorkspacePathError("PATH_INVALID", `Invalid MSYS path: "${raw}"`);
      }
      return handleAbsoluteNative(path.resolve(converted));
    } else if (/^[a-zA-Z]:/.test(normalizedSlashes) || normalizedSlashes.startsWith("/")) {
      // Reject drive-relative paths including bare "C:" (Fixes P1-01!)
      if (/^[a-zA-Z]:(?![/\\])/.test(raw)) {
        throw new WorkspacePathError(
          "PATH_INVALID",
          `Drive-relative Windows path is disallowed: "${raw}"`,
        );
      }
      return handleAbsoluteNative(path.resolve(raw));
    } else {
      relCandidate = normalizedSlashes;
    }

    const rawParts = relCandidate === "" || relCandidate === "." ? [] : relCandidate.split("/");
    for (const part of rawParts) {
      if (part === "" || part === "." || part === "..") continue;
      validatePathSegmentsForPlatform([part], this.platform);
    }

    const posixClean = path.posix.normalize(relCandidate === "" ? "." : relCandidate);
    if (posixClean === ".." || posixClean.startsWith("../") || path.posix.isAbsolute(posixClean)) {
      if (this.allowFullFilesystem) {
        const resolvedAbs = path.resolve(targetRoot.realPath, relCandidate);
        return handleAbsoluteNative(resolvedAbs);
      }
      throw new WorkspacePathError(
        "PATH_DENIED",
        `Path traverses outside authorized workspace root: "${raw}"`,
      );
    }

    const segments = posixClean === "." ? [] : posixClean.split("/").filter(Boolean);
    validatePathSegmentsForPlatform(segments, this.platform);
    return { targetRoot, segments };
  }

  /**
   * Resolves a directory entry WITHOUT following a trailing symlink (for safe move/delete
   * so deleting/moving a cross-dir symlink `folderA/alias -> folderB/data` operates strictly on
   * `folderA/alias` and NEVER targets `folderB/alias` or `folderB/data`! Fixes P0-E & P0-09).
   */
  resolveEntry(
    inputPath: string,
    opts?: { requireWritable?: boolean; checkNoReadOnlyDescendants?: boolean },
  ): ResolvedWorkspacePath {
    const parsed = this.parseRootAndSegments(inputPath);
    if (parsed.externalAbs !== undefined) {
      const parentAbs = path.dirname(parsed.externalAbs);
      const isRootItself = parentAbs === parsed.externalAbs || parsed.segments.length === 0;
      const extRoot = makeExternalRoot(parsed.externalAbs);
      if (isRootItself) {
        return {
          root: extRoot,
          isInsideWorkspace: false,
          relativePosix: "",
          virtualPath: toExternalVirtualPath(parsed.externalAbs),
          nativePath: parsed.externalAbs,
          requestedNativePath: parsed.externalAbs,
          ioPath: toLongWindowsPath(parsed.externalAbs),
          canonicalKey: normalizeForComparison(parsed.externalAbs, this.caseInsensitive),
        };
      }
      const { realPath: parentReal, canonicalized: parentCanonicalized } =
        resolveRealPathWithMissingTail(parentAbs);
      const leaf = parsed.segments[parsed.segments.length - 1]!;
      const entryNative = path.join(parentReal, leaf);
      if (opts?.requireWritable) {
        for (const root of this.roots.values()) {
          if (root.readOnly && isInsideRoot(entryNative, root.realPath, this.caseInsensitive)) {
            throw new WorkspacePathError(
              "PATH_DENIED",
              `Entry lies inside read-only authorized root "${root.id}": "${inputPath}"`,
            );
          }
        }
      }
      if (opts?.checkNoReadOnlyDescendants) {
        this.assertNoReadOnlyDescendants(entryNative, inputPath);
      }
      const matched = parentCanonicalized ? this.matchAuthorizedRoot(entryNative) : null;
      if (matched) {
        const rel = path.relative(matched.realPath, entryNative).replaceAll("\\", "/");
        return {
          root: matched,
          isInsideWorkspace: true,
          relativePosix: rel,
          virtualPath: matched.id === "." ? rel : `${matched.id}/${rel}`,
          nativePath: entryNative,
          requestedNativePath: entryNative,
          ioPath: toLongWindowsPath(entryNative),
          canonicalKey: normalizeForComparison(entryNative, this.caseInsensitive),
        };
      }
      const rel = path.relative(extRoot.realPath, entryNative).replaceAll("\\", "/");
      return {
        root: extRoot,
        isInsideWorkspace: false,
        relativePosix: rel,
        virtualPath: toExternalVirtualPath(entryNative),
        nativePath: entryNative,
        requestedNativePath: entryNative,
        ioPath: toLongWindowsPath(entryNative),
        canonicalKey: normalizeForComparison(entryNative, this.caseInsensitive),
      };
    }

    const { targetRoot, segments } = parsed;
    if (segments.length === 0) {
      if (opts?.requireWritable) {
        for (const root of this.roots.values()) {
          if (
            root.readOnly &&
            isInsideRoot(targetRoot.realPath, root.realPath, this.caseInsensitive)
          ) {
            throw new WorkspacePathError("PATH_DENIED", `Root is read-only: "${inputPath}"`);
          }
        }
      }
      if (opts?.checkNoReadOnlyDescendants) {
        this.assertNoReadOnlyDescendants(targetRoot.realPath, inputPath);
      }
      return {
        root: targetRoot,
        isInsideWorkspace: true,
        relativePosix: "",
        virtualPath: targetRoot.id,
        nativePath: targetRoot.realPath,
        requestedNativePath: targetRoot.realPath,
        ioPath: toLongWindowsPath(targetRoot.realPath),
        canonicalKey: normalizeForComparison(targetRoot.realPath, this.caseInsensitive),
      };
    }

    const parentSegments = segments.slice(0, -1);
    const leaf = segments[segments.length - 1]!;
    const parentCandidate =
      parentSegments.length === 0
        ? targetRoot.realPath
        : path.join(targetRoot.realPath, ...parentSegments);
    const { realPath: parentReal, canonicalized: parentCanonicalized } =
      resolveRealPathWithMissingTail(parentCandidate);
    const parentInsideRoot =
      parentCanonicalized && isInsideRoot(parentReal, targetRoot.realPath, this.caseInsensitive);
    if (!parentInsideRoot && !this.allowFullFilesystem) {
      throw new WorkspacePathError(
        "PATH_DENIED",
        !parentCanonicalized
          ? `Cannot verify canonical parent path inside workspace: "${inputPath}"`
          : `Parent directory escapes workspace root: "${inputPath}"`,
      );
    }

    const entryNative = path.join(parentReal, leaf);
    if (opts?.requireWritable) {
      for (const root of this.roots.values()) {
        if (root.readOnly && isInsideRoot(entryNative, root.realPath, this.caseInsensitive)) {
          throw new WorkspacePathError(
            "PATH_DENIED",
            `Entry lies inside read-only authorized root "${root.id}": "${inputPath}"`,
          );
        }
      }
    }
    if (opts?.checkNoReadOnlyDescendants) {
      this.assertNoReadOnlyDescendants(entryNative, inputPath);
    }

    if (!parentInsideRoot) {
      const extRoot = makeExternalRoot(entryNative);
      const rel = path.relative(extRoot.realPath, entryNative).replaceAll("\\", "/");
      return {
        root: extRoot,
        isInsideWorkspace: false,
        relativePosix: rel,
        virtualPath: toExternalVirtualPath(entryNative),
        nativePath: entryNative,
        requestedNativePath: entryNative,
        ioPath: toLongWindowsPath(entryNative),
        canonicalKey: normalizeForComparison(entryNative, this.caseInsensitive),
      };
    }

    const rel = path.relative(targetRoot.realPath, entryNative).replaceAll("\\", "/");
    return {
      root: targetRoot,
      isInsideWorkspace: true,
      relativePosix: rel,
      virtualPath: targetRoot.id === "." ? rel : `${targetRoot.id}/${rel}`,
      nativePath: entryNative,
      requestedNativePath: entryNative,
      ioPath: toLongWindowsPath(entryNative),
      canonicalKey: normalizeForComparison(entryNative, this.caseInsensitive),
    };
  }

  /**
   * Blocks moving or deleting a parent directory that contains a read-only authorized root (P0-E).
   */
  assertNoReadOnlyDescendants(dirAbs: string, rawInput: string): void {
    for (const root of this.roots.values()) {
      if (root.readOnly && isInsideRoot(root.realPath, dirAbs, this.caseInsensitive)) {
        throw new WorkspacePathError(
          "PATH_DENIED",
          `Directory contains read-only authorized root "${root.id}" and cannot be moved or deleted: "${rawInput}"`,
        );
      }
    }
  }

  reverify(
    resolved: ResolvedWorkspacePath,
    opts?: { requireWritable?: boolean },
  ): ResolvedWorkspacePath {
    const fresh = this.resolve(resolved.virtualPath, opts);
    if (fresh.canonicalKey !== resolved.canonicalKey) {
      throw new WorkspacePathError(
        "PATH_DENIED",
        `Target path identity changed during operation: "${resolved.virtualPath}"`,
      );
    }
    return fresh;
  }

  toVirtualPath(nativeAbsPath: string): string | null {
    const resolved = path.resolve(nativeAbsPath);
    const matched = this.matchAuthorizedRoot(resolved);
    if (!matched) {
      return this.allowFullFilesystem ? toExternalVirtualPath(resolved) : null;
    }
    const rel = path.relative(matched.realPath, resolved).replaceAll("\\", "/");
    if (matched.id === ".") return rel === "" ? "." : rel;
    return rel === "" ? matched.id : `${matched.id}/${rel}`;
  }

  toClientDisplayPath(virtualPath: string): string {
    try {
      return this.resolve(virtualPath).nativePath;
    } catch {
      return virtualPath;
    }
  }

  private matchAuthorizedRoot(absNative: string): AuthorizedRoot | null {
    let best: AuthorizedRoot | null = null;
    let bestLen = -1;
    for (const root of this.roots.values()) {
      for (const base of [root.realPath, root.displayPath]) {
        if (isInsideRoot(absNative, base, this.caseInsensitive)) {
          if (base.length > bestLen) {
            best = root;
            bestLen = base.length;
          }
        }
      }
    }
    return best;
  }
}
