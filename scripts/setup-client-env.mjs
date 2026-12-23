#!/usr/bin/env node
/**
 * T3 Code · Remote Workspace Edition — Client Environment Setup & Health Check
 *
 * Automates the local workstation setup items that improve Agent speed & reliability:
 *   1. Pre-installs T3's pinned `chrome-headless-shell` (reading VERSION & SHA-256 directly
 *      from `apps/server/src/preview/PreviewBrowser.ts`, with proxy support + SHA-256 verification)
 *      so HTML preview / screenshot tools never stall on cold start.
 *   2. Checks (and optionally installs with --install-tools) `ripgrep` (rg) for fast workspace_grep
 *      and `pnpm` via Corepack.
 *   3. Optionally scans a workspace directory (`--workspace <dir>`) for Git `dubious ownership`
 *      repositories and prints or applies (`--fix-git-safe-dir`) a scoped `safe.directory` rule.
 *
 * Usage:
 *   node scripts/setup-client-env.mjs                     # Check env + pre-install preview browser
 *   node scripts/setup-client-env.mjs --check             # Read-only health check (no changes)
 *   node scripts/setup-client-env.mjs --install-tools     # Also install ripgrep & enable pnpm
 *   node scripts/setup-client-env.mjs --proxy http://127.0.0.1:7890
 *   node scripts/setup-client-env.mjs --workspace D:/Projects --fix-git-safe-dir
 */

import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const PREVIEW_BROWSER_SRC = path.join(REPO_ROOT, "apps", "server", "src", "preview", "PreviewBrowser.ts");

function parseArgs(argv) {
  const opts = {
    checkOnly: false,
    skipBrowser: false,
    installTools: false,
    fixGitSafeDir: false,
    proxy: process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || "",
    baseDir: path.join(os.homedir(), ".t3", "userdata"),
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
    else if (a === "--base-dir" && argv[i + 1]) opts.baseDir = path.resolve(argv[++i]);
    else if (a === "--workspace" && argv[i + 1]) opts.workspace = path.resolve(argv[++i]);
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function runCmd(cmd, args, extra = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    windowsHide: true,
    ...extra,
  });
}

function commandVersion(cmd, args = ["--version"]) {
  let res = runCmd(cmd, args);
  if ((res.error || res.status !== 0) && process.platform === "win32") {
    res = runCmd("cmd.exe", ["/d", "/c", cmd, ...args]);
  }
  if (res.error || res.status !== 0) return null;
  const line = `${res.stdout || ""}${res.stderr || ""}`.trim().split(/\r?\n/)[0] || "installed";
  return line.trim();
}

function resolveChromePlatform(platform = process.platform, arch = process.arch) {
  if (platform === "linux") return arch === "x64" ? "linux64" : arch === "arm64" ? "linux-arm64" : null;
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : null;
  if (platform === "win32") return arch === "ia32" ? "win32" : arch === "x64" || arch === "arm64" ? "win64" : null;
  return null;
}

function readPinnedBrowserRelease() {
  if (!fs.existsSync(PREVIEW_BROWSER_SRC)) {
    throw new Error(`Cannot locate ${PREVIEW_BROWSER_SRC}`);
  }
  const src = fs.readFileSync(PREVIEW_BROWSER_SRC, "utf8");
  const verMatch = src.match(/export\s+const\s+VERSION\s*=\s*"([^"]+)"/);
  if (!verMatch) {
    throw new Error("Could not parse pinned VERSION from PreviewBrowser.ts");
  }
  const version = verMatch[1];
  const chromePlat = resolveChromePlatform();
  if (!chromePlat) {
    throw new Error(`Unsupported platform/arch: ${process.platform}/${process.arch}`);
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
    exeName: process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell",
  };
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function ensurePreviewBrowser(opts) {
  const release = readPinnedBrowserRelease();
  const targetDir = path.join(opts.baseDir, "tools", "chrome-headless-shell", release.platform, release.version);
  const targetExe = path.join(targetDir, release.exeName);

  if (fs.existsSync(targetExe)) {
    const sizeMb = (fs.statSync(targetExe).size / (1024 * 1024)).toFixed(1);
    console.log(`[OK]   chrome-headless-shell ${release.version} (${release.platform}) ready: ${targetExe} (${sizeMb} MB)`);
    return true;
  }

  if (opts.checkOnly || opts.skipBrowser) {
    console.log(`[MISS] chrome-headless-shell ${release.version} (${release.platform}) not pre-installed at ${targetExe}`);
    return false;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-preview-browser-"));
  const zipPath = path.join(tmpDir, `chrome-headless-shell-${release.platform}.zip`);
  const extractDir = path.join(tmpDir, "extract");
  try {
    const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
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
    const dl = spawnSync(curlBin, curlArgs, { stdio: "inherit", windowsHide: true });
    if (dl.error || dl.status !== 0) {
      throw new Error(`curl download failed (code=${dl.status ?? dl.error?.message})`);
    }

    const actualSha = sha256File(zipPath);
    if (actualSha !== release.sha256) {
      throw new Error(`SHA-256 mismatch! expected=${release.sha256}, actual=${actualSha}`);
    }
    console.log(`[OK]   SHA-256 verified (${actualSha.slice(0, 16)}...)`);

    fs.mkdirSync(extractDir, { recursive: true });
    if (process.platform === "win32") {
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

    const nestedRoot = path.join(extractDir, `chrome-headless-shell-${release.platform}`);
    const srcRoot = fs.existsSync(nestedRoot) ? nestedRoot : extractDir;
    const stagingDir = `${targetDir}.staging-${process.pid}`;
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.cpSync(srcRoot, stagingDir, { recursive: true });
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.renameSync(stagingDir, targetDir);

    if (process.platform !== "win32" && fs.existsSync(targetExe)) {
      fs.chmodSync(targetExe, 0o755);
    }
    if (!fs.existsSync(targetExe)) {
      throw new Error(`Extracted archive did not produce ${targetExe}`);
    }
    console.log(`[OK]   Installed chrome-headless-shell ${release.version} -> ${targetExe}`);
    return true;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function checkAndInstallTools(opts) {
  const rgVer = commandVersion("rg");
  if (rgVer) {
    console.log(`[OK]   ripgrep: ${rgVer}`);
  } else {
    console.log("[WARN] ripgrep (rg) not found in PATH (workspace_grep will fall back to slower Node scan)");
    if (opts.installTools && !opts.checkOnly) {
      if (process.platform === "win32") {
        console.log("[ACT]  Installing ripgrep via winget...");
        spawnSync("winget", ["install", "--id", "BurntSushi.ripgrep.MSVC", "-e", "--accept-source-agreements", "--accept-package-agreements"], {
          stdio: "inherit",
        });
      } else if (process.platform === "darwin") {
        console.log("[ACT]  Installing ripgrep via brew...");
        spawnSync("brew", ["install", "ripgrep"], { stdio: "inherit" });
      } else {
        console.log("       Linux hint: sudo apt-get install -y ripgrep");
      }
    } else {
      const hint =
        process.platform === "win32"
          ? "winget install BurntSushi.ripgrep.MSVC"
          : process.platform === "darwin"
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
      const res = spawnSync(process.platform === "win32" ? "corepack.cmd" : "corepack", ["enable", "pnpm"], {
        stdio: "inherit",
      });
      if (res.status !== 0) {
        console.log("       Corepack fallback hint: npm install -g pnpm");
      }
    } else {
      console.log("       Install hint: corepack enable pnpm");
    }
  }

  const gitVer = commandVersion("git");
  console.log(gitVer ? `[OK]   git: ${gitVer}` : "[WARN] git not found in PATH");

  if (process.platform === "win32") {
    const pwshVer = commandVersion("pwsh");
    console.log(pwshVer ? `[OK]   pwsh: ${pwshVer}` : "[INFO] pwsh (PowerShell 7) not found; Windows PowerShell 5.1 will be used");
  }
}

function checkWorkspaceGitOwnership(opts) {
  if (!opts.workspace) return;
  if (!fs.existsSync(opts.workspace)) {
    console.log(`[WARN] Workspace directory does not exist: ${opts.workspace}`);
    return;
  }
  const entries = fs.readdirSync(opts.workspace, { withFileTypes: true });
  const repoDirs = [];
  if (fs.existsSync(path.join(opts.workspace, ".git"))) repoDirs.push(opts.workspace);
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const p = path.join(opts.workspace, ent.name);
    if (fs.existsSync(path.join(p, ".git"))) repoDirs.push(p);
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
    console.log(`[OK]   Git ownership verified across ${repoDirs.length}/${repoDirs.length} repositories in ${opts.workspace}`);
    return;
  }

  const normalizedGlob = `${opts.workspace.replace(/\\/g, "/").replace(/\/+$/, "")}/*`;
  console.log(`[WARN] ${dubious.length}/${repoDirs.length} Git repos in ${opts.workspace} have dubious ownership errors.`);
  if (opts.fixGitSafeDir && !opts.checkOnly) {
    const res = runCmd("git", ["config", "--global", "--add", "safe.directory", normalizedGlob]);
    if (res.status === 0) {
      console.log(`[OK]   Added scoped Git safe.directory: ${normalizedGlob}`);
    } else {
      console.error(`[ERR]  Failed to add safe.directory: ${res.stderr}`);
    }
  } else {
    console.log(`       Recommended scoped fix: git config --global --add safe.directory "${normalizedGlob}"`);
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
