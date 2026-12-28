import { optionalFields } from "../optionalFields.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceRegistry, RemoteWorkspaceHost } from "./server.ts";
import { AdminStore } from "./adminStore.ts";
import { encodeRemoteAccessKey } from "../protocol/accessKey.ts";
import type { AgentEngineKind } from "../protocol/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv: string[]) {
  const cmd = argv[0] ?? "serve";
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, "true");
      }
    } else {
      positional.push(arg);
    }
  }
  return { cmd, flags, positional };
}

async function tryLiveAdmin(
  dataDir: string,
  method: "GET" | "POST",
  endpoint: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const adminMetaPath = path.join(dataDir, "admin.json");
  if (!fs.existsSync(adminMetaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(adminMetaPath, "utf8")) as {
      port: number;
      token: string;
    };
    const resp = await fetch(`http://127.0.0.1:${meta.port}${endpoint}`, {
      method,
      headers: {
        "x-t3rw-admin-token": meta.token,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const { cmd, flags, positional } = parseArgs(process.argv.slice(2));
  const dataDir = flags.get("data-dir") ?? path.join(os.homedir(), ".t3-remote-host");
  const registryPath = path.join(dataDir, "devices.json");
  const registry = new DeviceRegistry(registryPath);

  if (cmd === "pair") {
    const deviceId = positional[0];
    if (!deviceId) {
      console.error("Usage: host pair <deviceId> [--name <label>] [--token <explicitToken>]");
      process.exit(1);
    }
    const name = flags.get("name") ?? deviceId;
    const live = await tryLiveAdmin(dataDir, "POST", "/admin/pair", {
      deviceId,
      deviceName: name,
      ...(flags.get("token") ? { token: flags.get("token") } : {}),
    });
    if (live) {
      const accessKey =
        typeof live.accessKey === "string"
          ? live.accessKey
          : typeof live.token === "string"
            ? encodeRemoteAccessKey(deviceId, live.token)
            : undefined;
      console.log(
        JSON.stringify(
          { ...live, ...(accessKey ? { accessKey } : {}), appliedLive: true },
          null,
          2,
        ),
      );
      return;
    }
    const paired = registry.pairDevice(deviceId, name, flags.get("token"));
    const accessKey = encodeRemoteAccessKey(paired.deviceId, paired.token);
    console.log(JSON.stringify({ ...paired, accessKey, appliedLive: false }, null, 2));
    return;
  }

  if (cmd === "revoke") {
    const deviceId = positional[0];
    if (!deviceId) {
      console.error("Usage: host revoke <deviceId>");
      process.exit(1);
    }
    // Live revoke immediately kicks active socket & destroys leases (fixes P0-05!)
    const live = await tryLiveAdmin(dataDir, "POST", "/admin/revoke", { deviceId });
    if (live) {
      console.log(JSON.stringify({ ...live, appliedLive: true }, null, 2));
      return;
    }
    const ok = registry.revokeDevice(deviceId);
    console.log(JSON.stringify({ deviceId, revoked: ok, appliedLive: false }, null, 2));
    return;
  }

  if (cmd === "create-key") {
    const name = positional.join(" ").trim() || flags.get("name")?.trim() || "";
    if (!name) {
      console.error(
        "Usage: host create-key <name> [--note ...] [--daily-limit N] [--monthly-limit N] [--max-sessions N] [--engines codex,claude,agy] [--ips ip1,ip2]",
      );
      process.exit(1);
    }
    const enginesRaw = flags.get("engines");
    const allowedEngines = enginesRaw
      ? (enginesRaw
          .split(",")
          .map((s) => s.trim())
          .filter((e) => e === "codex" || e === "claude" || e === "agy") as AgentEngineKind[])
      : undefined;
    const ipsRaw = flags.get("ips");
    const allowedIps = ipsRaw
      ? ipsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const payload = {
      name,
      note: flags.get("note") ?? "",
      ...optionalFields({ expiresAt: flags.get("expires-at") }),
      ...(allowedEngines && allowedEngines.length > 0 ? { allowedEngines } : {}),
      ...(flags.get("max-sessions")
        ? { maxConcurrentSessions: Number(flags.get("max-sessions")) }
        : {}),
      ...(flags.get("daily-limit") ? { dailyTokenLimit: Number(flags.get("daily-limit")) } : {}),
      ...(flags.get("monthly-limit")
        ? { monthlyTokenLimit: Number(flags.get("monthly-limit")) }
        : {}),
      allowedIps,
    };
    const live = await tryLiveAdmin(dataDir, "POST", "/admin/keys/create", payload);
    if (live) {
      console.log(JSON.stringify({ ...live, appliedLive: true }, null, 2));
      return;
    }
    const store = new AdminStore(dataDir);
    const created = store.createApiKey(payload, "127.0.0.1");
    console.log(
      JSON.stringify(
        { ok: true, key: created.record, apiKey: created.apiKey, appliedLive: false },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "list-keys") {
    const live = await tryLiveAdmin(dataDir, "GET", "/admin/keys/list");
    if (live) {
      console.log(JSON.stringify({ ...live, appliedLive: true }, null, 2));
      return;
    }
    const store = new AdminStore(dataDir);
    console.log(
      JSON.stringify({ ok: true, keys: store.listApiKeys(), appliedLive: false }, null, 2),
    );
    return;
  }

  if (cmd === "revoke-key") {
    const keyId = positional[0];
    if (!keyId) {
      console.error("Usage: host revoke-key <keyId>");
      process.exit(1);
    }
    const live = await tryLiveAdmin(dataDir, "POST", "/admin/keys/revoke", { keyId });
    if (live) {
      console.log(JSON.stringify({ ...live, appliedLive: true }, null, 2));
      return;
    }
    const store = new AdminStore(dataDir);
    const revoked = store.revokeApiKey(keyId, "127.0.0.1");
    console.log(JSON.stringify({ ok: true, keyId, revoked, appliedLive: false }, null, 2));
    return;
  }

  if (cmd === "set-admin-password") {
    const password = positional[0] ?? flags.get("password") ?? "";
    if (!password || password.trim().length < 8) {
      console.error("Usage: host set-admin-password <password (min 8 chars)>");
      process.exit(1);
    }
    const live = await tryLiveAdmin(dataDir, "POST", "/admin/password/set", { password });
    if (live) {
      console.log(JSON.stringify({ ...live, appliedLive: true }, null, 2));
      return;
    }
    const store = new AdminStore(dataDir);
    store.setAdminPassword(password, "127.0.0.1");
    console.log(JSON.stringify({ ok: true, appliedLive: false }, null, 2));
    return;
  }

  if (cmd === "list-devices" || cmd === "list") {
    const live = await tryLiveAdmin(dataDir, "GET", "/admin/devices");
    if (live) {
      console.log(JSON.stringify({ ...live, appliedLive: true }, null, 2));
      return;
    }
    console.log(JSON.stringify({ devices: registry.listDevices(), appliedLive: false }, null, 2));
    return;
  }

  if (cmd === "serve") {
    const host = flags.get("host") ?? "127.0.0.1";
    const port = Number.parseInt(flags.get("port") ?? "18920", 10);
    const codexAuthDir = flags.get("codex-auth-dir") ?? path.join(os.homedir(), ".codex");
    const codexExe = flags.get("codex-exe");
    const codexAgentsMdFile =
      flags.get("codex-agents-md-file") ?? process.env.T3_RW_CODEX_AGENTS_MD_FILE;
    const claudeExe = flags.get("claude-exe");
    const claudeMdFile = flags.get("claude-md-file") ?? process.env.T3_RW_CLAUDE_MD_FILE;
    const claudeConfigDir = flags.get("claude-config-dir");
    const claudeProxyUrl = flags.get("claude-proxy-url");
    const claudeProxyVerified = flags.get("claude-proxy-verified") === "true";
    const agyExe = flags.get("agy-exe");
    const agyMdFile = flags.get("agy-md-file") ?? process.env.T3_RW_AGY_MD_FILE;
    const agyAuthDir = flags.get("agy-auth-dir");
    const egressProxyUrl = flags.get("egress-proxy") ?? process.env.T3_RW_EGRESS_PROXY;
    const requireExitIp = flags.get("require-exit-ip") ?? process.env.T3_RW_REQUIRE_EXIT_IP;
    const allowDirectEgress =
      flags.get("allow-direct-egress") === "true" ||
      process.env.T3_RW_ALLOW_DIRECT_EGRESS === "1" ||
      process.env.T3_RW_ALLOW_DIRECT_EGRESS === "true";
    const maxPerDeviceRaw = flags.get("max-per-device");
    const maxTotalRaw = flags.get("max-total-sessions");
    const maxActiveRunnersPerDevice = maxPerDeviceRaw
      ? Number.parseInt(maxPerDeviceRaw, 10)
      : undefined;
    const maxTotalActiveRunners = maxTotalRaw ? Number.parseInt(maxTotalRaw, 10) : undefined;
    const mcpBridgeScriptPath = path.resolve(__dirname, "../mcp/stdioBridge.js");

    const server = new RemoteWorkspaceHost({
      host,
      port,
      hostName: flags.get("host-name") ?? os.hostname(),
      dataDir,
      registry,
      codexAuthSourceDir: codexAuthDir,
      claudeProxyVerified,
      allowDirectEgress,
      ...optionalFields({
        adminPassword: flags.get("admin-password") ?? process.env.T3_RW_ADMIN_PASSWORD,
        codexExecutable: codexExe,
        codexAgentsMdFile,
        claudeExecutable: claudeExe,
        claudeMdFile,
        claudeConfigDir,
        claudeProxyUrl,
        agyExecutable: agyExe,
        agyMdFile,
        agyAuthDir,
        egressProxyUrl,
        requireExitIp,
        maxActiveRunnersPerDevice: Number.isFinite(maxActiveRunnersPerDevice)
          ? maxActiveRunnersPerDevice
          : undefined,
        maxTotalActiveRunners: Number.isFinite(maxTotalActiveRunners)
          ? maxTotalActiveRunners
          : undefined,
      }),
      mcpBridgeScriptPath,
    });

    await server.start();
    const httpBase = server.url
      .replace(/^ws:/i, "http:")
      .replace(/^wss:/i, "https:")
      .replace(/\/ws$/i, "");
    console.log(
      JSON.stringify({
        event: "host.listening",
        hostId: server.hostId,
        url: server.url,
        adminUrl: `${httpBase}/admin`,
        ...(server.adminStore.initialGeneratedPassword
          ? { initialAdminPasswordFile: path.join(dataDir, "admin-initial-password.txt") }
          : {}),
        port: server.port,
        capabilities: server.getHostCapabilities(),
      }),
    );

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await server.stop();
      if (server.hasLiveLeakedRunners()) {
        // Give stubborn child processes up to 10s for background reaper to confirm exit before forcing process exit
        const deadline = Date.now() + 10_000;
        while (server.hasLiveLeakedRunners() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        process.exit(server.hasLiveLeakedRunners() ? 1 : 0);
      }
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
