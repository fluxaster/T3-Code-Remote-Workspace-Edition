#!/usr/bin/env node
/**
 * Client environment setup & health check (run with `--help` for usage).
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node CLI script outside Effect runtime
const HOST_PLATFORM = NodeOS.platform();
// oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node CLI script outside Effect runtime
const HOST_ARCH = NodeOS.arch();
const __filename = NodeURL.fileURLToPath(import.meta.url);
const __dirname = NodePath.dirname(__filename);
const REPO_ROOT = NodePath.resolve(__dirname, "..");
const PREVIEW_BROWSER_SRC = NodePath.join(
  REPO_ROOT,
  "apps",
  "server",
  "src",
  "preview",
  "PreviewBrowser.ts",
);

function parseArgs(argv) {
  const opts = {
    checkOnly: false,
    skipBrowser: false,
    installTools: false,
    fixGitSafeDir: false,
    proxy: process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || "",
    baseDir: NodePath.join(NodeOS.homedir(), ".t3", "userdata"),
    workspace: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--check") opts.checkOnly = true;
    else if (a === "--skip-browser") opts.skipBrowser = true;
    else if (a === "--install-tools") opts.installTools = true;
    else if (a === "--fix-git-safe-dir") opts.fixGitSafeDir = true;
    else if (a === "--proxy" && argv[i + 1]) opts.proxy = argv[++i];
    else if (a === "--base-dir" && argv[i + 1]) opts.baseDir = NodePath.resolve(argv[++i]);
    else if (a === "--workspace" && argv[i + 1]) opts.workspace = NodePath.resolve(argv[++i]);
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function runCmd(cmd, args, extra = {}) {
  return NodeChildProcess.spawnSync(cmd, args, {
    encoding: "utf8",
    windowsHide: true,
    ...extra,
  });
}

function commandVersion(cmd, args = ["--version"]) {
  let res = runCmd(cmd, args);
  if ((res.error || res.status !== 0) && HOST_PLATFORM === "win32") {
    res = runCmd("cmd.exe", ["/d", "/c", cmd, ...args]);
  }
  if (res.error || res.status !== 0) return null;
  const line = `${res.stdout || ""}${res.stderr || ""}`.trim().split(/\r?\n/)[0] || "installed";
  return line.trim();
}

function resolveChromePlatform(platform = HOST_PLATFORM, arch = HOST_ARCH) {
  if (platform === "linux")
    return arch === "x64" ? "linux64" : arch === "arm64" ? "linux-arm64" : null;
  if (platform === "darwin")
    return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : null;
  if (platform === "win32")
    return arch === "ia32" ? "win32" : arch === "x64" || arch === "arm64" ? "win64" : null;
  return null;
}

function readPinnedBrowserRelease() {
  if (!NodeFS.existsSync(PREVIEW_BROWSER_SRC)) {
    throw new Error(`Cannot locate ${PREVIEW_BROWSER_SRC}`);
  }
  const src = NodeFS.readFileSync(PREVIEW_BROWSER_SRC, "utf8");
  const verMatch = src.match(/export\s+const\s+VERSION\s*=\s*"([^"]+)"/);
  if (!verMatch) {
    throw new Error("Could not parse pinned VERSION from PreviewBrowser.ts");
  }
  const version = verMatch[1];
  const chromePlat = resolveChromePlatform();
  if (!chromePlat) {
    throw new Error(`Unsupported platform/arch: ${HOST_PLATFORM}/${HOST_ARCH}`);
  }
  const escapedKey = chromePlat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryRe = new RegExp(
    `(?:"${escapedKey}"|${escapedKey})\\s*:\\s*\\{[\\s\\S]*?bytes\\s*:\\s*([0-9_]+)[\\s\\S]*?sha256\\s*:\\s*"([a-f0-9]{64})"`,
  );
  const entryMatch = src.match(entryRe);
  if (!entryMatch) {
    throw new Error(`Could not parse archive metadata for "${chromePlat}" from PreviewBrowser.ts`);
  }
  const bytes = Number.parseInt(entryMatch[1].replace(/_/g, ""), 10);
  const sha256 = entryMatch[2];
  return {
    version,
    platform: chromePlat,
    bytes,
    sha256,
    url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/${chromePlat}/chrome-headless-shell-${chromePlat}.zip`,
    exeName: HOST_PLATFORM === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell",
  };
}

function sha256File(filePath) {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = NodeFS.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
}

function ensurePreviewBrowser(opts) {
  const release = readPinnedBrowserRelease();
  const targetDir = NodePath.join(
    opts.baseDir,
    "tools",
    "chrome-headless-shell",
    release.platform,
    release.version,
  );
  const targetExe = NodePath.join(targetDir, release.exeName);

  if (NodeFS.existsSync(targetExe)) {
    const sizeMb = (NodeFS.statSync(targetExe).size / (1024 * 1024)).toFixed(1);
    console.log(
      `[OK]   chrome-headless-shell ${release.version} (${release.platform}) ready: ${targetExe} (${sizeMb} MB)`,
    );
    return true;
  }

  if (opts.checkOnly || opts.skipBrowser) {
    console.log(
      `[MISS] chrome-headless-shell ${release.version} (${release.platform}) not pre-installed at ${targetExe}`,
    );
    return false;
  }

  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-preview-browser-"));
  const zipPath = NodePath.join(tmpDir, `chrome-headless-shell-${release.platform}.zip`);
  const extractDir = NodePath.join(tmpDir, "extract");
  try {
    const curlBin = HOST_PLATFORM === "win32" ? "curl.exe" : "curl";
    const curlArgs = ["-fL", "--retry", "3", "--connect-timeout", "15", "-o", zipPath];
    if (opts.proxy) {
      curlArgs.push("-x", opts.proxy);
    }
    curlArgs.push(release.url);

    console.log(
      `[DL]   Downloading chrome-headless-shell ${release.version} (${(release.bytes / 1_000_000).toFixed(1)} MB)` +
        (opts.proxy ? ` via ${opts.proxy}` : "") +
        "...",
    );
    const dl = NodeChildProcess.spawnSync(curlBin, curlArgs, {
      stdio: "inherit",
      windowsHide: true,
    });
    if (dl.error || dl.status !== 0) {
      throw new Error(`curl download failed (code=${dl.status ?? dl.error?.message})`);
    }

    const actualSha = sha256File(zipPath);
    if (actualSha !== release.sha256) {
      throw new Error(`SHA-256 mismatch! expected=${release.sha256}, actual=${actualSha}`);
    }
    console.log(`[OK]   SHA-256 verified (${actualSha.slice(0, 16)}...)`);

    NodeFS.mkdirSync(extractDir, { recursive: true });
    if (HOST_PLATFORM === "win32") {
      const unzip = runCmd("tar.exe", ["-xf", zipPath, "-C", extractDir]);
      if (unzip.status !== 0) {
        const ps = runCmd("powershell.exe", [
          "-NoProfile",
          "-Command",
          `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ]);
        if (ps.status !== 0) {
          throw new Error(`Failed to extract zip: ${ps.stderr || unzip.stderr}`);
        }
      }
    } else {
      const unzip = runCmd("unzip", ["-q", zipPath, "-d", extractDir]);
      if (unzip.status !== 0) {
        throw new Error(`unzip failed: ${unzip.stderr}`);
      }
    }

    const nestedRoot = NodePath.join(extractDir, `chrome-headless-shell-${release.platform}`);
    const srcRoot = NodeFS.existsSync(nestedRoot) ? nestedRoot : extractDir;
    const stagingDir = `${targetDir}.staging-${process.pid}`;
    NodeFS.rmSync(stagingDir, { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.dirname(targetDir), { recursive: true });
    NodeFS.cpSync(srcRoot, stagingDir, { recursive: true });
    if (NodeFS.existsSync(targetDir)) {
      NodeFS.rmSync(targetDir, { recursive: true, force: true });
    }
    NodeFS.renameSync(stagingDir, targetDir);

    if (HOST_PLATFORM !== "win32" && NodeFS.existsSync(targetExe)) {
      NodeFS.chmodSync(targetExe, 0o755);
    }
    if (!NodeFS.existsSync(targetExe)) {
      throw new Error(`Extracted archive did not produce ${targetExe}`);
    }
    console.log(`[OK]   Installed chrome-headless-shell ${release.version} -> ${targetExe}`);
    return true;
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function checkAndInstallTools(opts) {
  const rgVer = commandVersion("rg");
  if (rgVer) {
    console.log(`[OK]   ripgrep: ${rgVer}`);
  } else {
    console.log(
      "[WARN] ripgrep (rg) not found in PATH (workspace_grep will fall back to slower Node scan)",
    );
    if (opts.installTools && !opts.checkOnly) {
      if (HOST_PLATFORM === "win32") {
        console.log("[ACT]  Installing ripgrep via winget...");
        NodeChildProcess.spawnSync(
          "winget",
          [
            "install",
            "--id",
            "BurntSushi.ripgrep.MSVC",
            "-e",
            "--accept-source-agreements",
            "--accept-package-agreements",
          ],
          {
            stdio: "inherit",
          },
        );
      } else if (HOST_PLATFORM === "darwin") {
        console.log("[ACT]  Installing ripgrep via brew...");
        NodeChildProcess.spawnSync("brew", ["install", "ripgrep"], { stdio: "inherit" });
      } else {
        console.log("       Linux hint: sudo apt-get install -y ripgrep");
      }
    } else {
      const hint =
        HOST_PLATFORM === "win32"
          ? "winget install BurntSushi.ripgrep.MSVC"
          : HOST_PLATFORM === "darwin"
            ? "brew install ripgrep"
            : "sudo apt-get install -y ripgrep";
      console.log(`       Install hint: ${hint}`);
    }
  }

  const pnpmVer = commandVersion("pnpm");
  if (pnpmVer) {
    console.log(`[OK]   pnpm: ${pnpmVer}`);
  } else {
    console.log("[WARN] pnpm not found in PATH");
    if (opts.installTools && !opts.checkOnly) {
      console.log("[ACT]  Enabling pnpm via corepack...");
      const res = NodeChildProcess.spawnSync(
        HOST_PLATFORM === "win32" ? "corepack.cmd" : "corepack",
        ["enable", "pnpm"],
        {
          stdio: "inherit",
        },
      );
      if (res.status !== 0) {
        console.log("       Corepack fallback hint: npm install -g pnpm");
      }
    } else {
      console.log("       Install hint: corepack enable pnpm");
    }
  }

  const gitVer = commandVersion("git");
  console.log(gitVer ? `[OK]   git: ${gitVer}` : "[WARN] git not found in PATH");

  if (HOST_PLATFORM === "win32") {
    const pwshVer = commandVersion("pwsh");
    console.log(
      pwshVer
        ? `[OK]   pwsh: ${pwshVer}`
        : "[INFO] pwsh (PowerShell 7) not found; Windows PowerShell 5.1 will be used",
    );
  }
}

function checkWorkspaceGitOwnership(opts) {
  if (!opts.workspace) return;
  if (!NodeFS.existsSync(opts.workspace)) {
    console.log(`[WARN] Workspace directory does not exist: ${opts.workspace}`);
    return;
  }
  const entries = NodeFS.readdirSync(opts.workspace, { withFileTypes: true });
  const repoDirs = [];
  if (NodeFS.existsSync(NodePath.join(opts.workspace, ".git"))) repoDirs.push(opts.workspace);
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const p = NodePath.join(opts.workspace, ent.name);
    if (NodeFS.existsSync(NodePath.join(p, ".git"))) repoDirs.push(p);
  }
  if (repoDirs.length === 0) {
    console.log(`[INFO] No Git repositories found directly under ${opts.workspace}`);
    return;
  }

  const dubious = [];
  for (const repo of repoDirs) {
    const res = runCmd("git", ["-C", repo, "status", "--porcelain"]);
    if (res.status !== 0 && /dubious ownership/i.test(res.stderr || "")) {
      dubious.push(repo);
    }
  }
  if (dubious.length === 0) {
    console.log(
      `[OK]   Git ownership verified across ${repoDirs.length}/${repoDirs.length} repositories in ${opts.workspace}`,
    );
    return;
  }

  const normalizedGlob = `${opts.workspace.replace(/\\/g, "/").replace(/\/+$/, "")}/*`;
  console.log(
    `[WARN] ${dubious.length}/${repoDirs.length} Git repos in ${opts.workspace} have dubious ownership errors.`,
  );
  if (opts.fixGitSafeDir && !opts.checkOnly) {
    const res = runCmd("git", ["config", "--global", "--add", "safe.directory", normalizedGlob]);
    if (res.status === 0) {
      console.log(`[OK]   Added scoped Git safe.directory: ${normalizedGlob}`);
    } else {
      console.error(`[ERR]  Failed to add safe.directory: ${res.stderr}`);
    }
  } else {
    console.log(
      `       Recommended scoped fix: git config --global --add safe.directory "${normalizedGlob}"`,
    );
    console.log("       (Or re-run with --fix-git-safe-dir)");
  }
}

function printHelp() {
  console.log(`T3 Code · Remote Workspace Edition — Client Environment Setup

Usage:
  node scripts/setup-client-env.mjs [options]

Options:
  --check                  Read-only check; do not download or modify anything
  --skip-browser           Skip chrome-headless-shell pre-installation
  --install-tools          Attempt to install missing ripgrep (rg) and enable pnpm
  --proxy <url>            Proxy URL for browser download (default: HTTPS_PROXY / ALL_PROXY)
  --base-dir <path>        T3 userdata directory (default: ~/.t3/userdata)
  --workspace <path>       Scan immediate Git repos under <path> for dubious ownership
  --fix-git-safe-dir       Add scoped Git safe.directory "<workspace>/*" when dubious ownership is found
  -h, --help               Show this help message
`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  console.log("=== T3 Code · Remote Workspace Client Environment Setup ===");
  checkAndInstallTools(opts);
  ensurePreviewBrowser(opts);
  checkWorkspaceGitOwnership(opts);
}

main();
