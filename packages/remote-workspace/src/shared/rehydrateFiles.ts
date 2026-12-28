import * as path from "node:path";

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\.(?!example$|sample$|template$).+)?|\.npmrc|\.netrc|\.pypirc|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|auth\.json|oauth-token\.json|\.credentials\.json|credentials\.json|secrets?\.(?:json|ya?ml|toml|env|txt))$/i;

const SENSITIVE_SUBSTR_RE = /(?:^|[._-])(?:secret|credential|private[_-]?key|token)(?:[._-]|$)/i;

const SKIP_EXACT_BASENAMES = new Set<string>(["claude.md", "agents.md", "claude.local.md"]);

const BINARY_OR_MEDIA_EXTS = new Set<string>([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tif",
  ".tiff",
  ".svgz",
  ".mp3",
  ".wav",
  ".m4a",
  ".ogg",
  ".flac",
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".bin",
  ".dat",
  ".pptx",
  ".docx",
  ".xlsx",
  ".xls",
  ".doc",
  ".ppt",
  ".pyc",
  ".class",
  ".o",
  ".a",
]);

/**
 * Returns true if a workspace file path is eligible for automatic post-compact rehydration.
 * Excludes credentials/secrets, binary/media artifacts, and CLAUDE.md/AGENTS.md (already in static system prompt).
 */
export function shouldTrackWorkspaceFileForRehydrate(rawPath: string): boolean {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) return false;

  const posix = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = path.posix.basename(posix);
  if (!base || base === "." || base === "..") return false;

  const baseLower = base.toLowerCase();
  if (SKIP_EXACT_BASENAMES.has(baseLower)) return false;
  if (SENSITIVE_BASENAME_RE.test(base)) return false;

  const ext = path.posix.extname(baseLower);
  if (ext === ".pem" || ext === ".key" || ext === ".p12" || ext === ".pfx" || ext === ".jks") {
    return false;
  }
  if (BINARY_OR_MEDIA_EXTS.has(ext)) return false;
  if (SENSITIVE_SUBSTR_RE.test(baseLower)) return false;

  return true;
}
