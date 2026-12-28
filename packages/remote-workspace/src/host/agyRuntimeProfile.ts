import * as fs from "node:fs";
import * as path from "node:path";

function detectLinuxCaBundle(): string | undefined {
  if (process.platform !== "linux") return undefined;
  for (const candidate of [
    process.env.SSL_CERT_FILE,
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** Only the verified bridge may supply proxy settings. Bundled Python cannot use ALL_PROXY. */
export function buildAgyRuntimeProfile(
  geminiDir: string,
  proxyEnv: NodeJS.ProcessEnv,
  homeDir = geminiDir,
  appDir: "antigravity-acp" | "antigravity-cli" = "antigravity-acp",
): NodeJS.ProcessEnv {
  if (!homeDir.trim() || !geminiDir.trim()) throw new Error("Missing Agy profile directory");
  const home = path.resolve(homeDir);
  const config = path.join(home, ".config");
  const geminiHome = path.resolve(geminiDir);
  for (const dir of [home, config, geminiHome, path.join(geminiHome, appDir)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const keepKeys = [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "WINDIR",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "NODE_EXTRA_CA_CERTS",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keepKeys) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  // Isolate HOME / USERPROFILE into sandbox so agy never reads/writes host /root!
  env.HOME = env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = config;
  const http = proxyEnv.HTTP_PROXY ?? proxyEnv.http_proxy;
  const https = proxyEnv.HTTPS_PROXY ?? proxyEnv.https_proxy;
  const grpc = proxyEnv.GRPC_PROXY_EXP ?? proxyEnv.grpc_proxy ?? http ?? https;
  if (http) env.HTTP_PROXY = env.http_proxy = http;
  if (https) env.HTTPS_PROXY = env.https_proxy = https;
  if (grpc) env.GRPC_PROXY_EXP = env.grpc_proxy = grpc;
  env.NO_PROXY = proxyEnv.NO_PROXY ?? "127.0.0.1,localhost,::1";
  env.no_proxy = env.NO_PROXY;

  const caBundle = detectLinuxCaBundle();
  if (caBundle) {
    env.SSL_CERT_FILE = caBundle;
  }

  // Headless Linux compatibility: file token storage (no gnome-keyring/X11 needed) + no auto-update
  env.GEMINI_HOME = geminiHome;
  env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  env.PYTHONUNBUFFERED = "1";
  return env;
}
