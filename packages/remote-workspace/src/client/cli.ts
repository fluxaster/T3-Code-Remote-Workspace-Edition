import * as path from "node:path";
import { RemoteWorkspaceClient } from "./remoteClient.ts";
import { LocalWebConsole } from "./webConsole.ts";
import type { AgentEngineKind, RuntimeMode } from "../protocol/types.ts";

function parseFlags(argv: string[]) {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (v && !v.startsWith("--")) {
        flags.set(k, v);
        i++;
      } else {
        flags.set(k, "true");
      }
    }
  }
  return flags;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const serverUrl = flags.get("server") ?? "ws://127.0.0.1:18920/ws";
  const deviceId = flags.get("device") ?? "dev-local";
  const token = flags.get("token") ?? "";
  const dir = path.resolve(flags.get("dir") ?? process.cwd());
  const engine = (flags.get("engine") ?? "codex") as AgentEngineKind;
  const runtimeMode = (flags.get("mode") ?? "full-access") as RuntimeMode;
  const prompt = flags.get("prompt");
  const effort = flags.get("effort") ?? "low";
  const model = flags.get("model");
  const webMode = flags.get("web") === "true";

  if (!token) {
    console.error(
      "Usage:\n  client --server ws://... --device <id> --token <token> --dir <path> --prompt <text>\n  client --web --port 18930 --server ws://... --device <id> --token <token> --dir <path>",
    );
    process.exit(1);
  }

  if (webMode) {
    const port = Number.parseInt(flags.get("port") ?? "18930", 10);
    const ui = new LocalWebConsole({
      port,
      serverUrl,
      deviceId,
      token,
      defaultDir: dir,
    });
    await ui.start();
    console.log(
      JSON.stringify({
        event: "web.listening",
        url: ui.launchUrl,
        note: "Open the tokenized launch URL above; API endpoints require session auth.",
      }),
    );
    const shutdown = async () => {
      await ui.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  if (!prompt) {
    console.error("Missing --prompt (or pass --web to launch local UI)");
    process.exit(1);
  }

  const client = new RemoteWorkspaceClient({
    serverUrl,
    deviceId,
    token,
    autoReconnect: false,
  });

  const hello = await client.connect();
  console.error(`[connected] host=${hello.hostName} device=${hello.deviceId}`);

  const modelOptions = {
    ...(model !== undefined ? { model } : {}),
    reasoningEffort: effort,
  };
  const session = await client.openThread({
    primaryDir: dir,
    engine,
    runtimeMode,
    ...modelOptions,
  });
  console.error(`[thread] id=${session.threadId} lease=${session.leaseId}`);

  const result = await client.runTurnToCompletion(session.threadId, prompt, {
    ...modelOptions,
    onEvent: (msg) => {
      const ev = msg.event;
      if (ev.kind === "tool.started") {
        console.error(
          `[tool.start]${ev.subagentThreadId ? `[sub:${ev.subagentThreadId.slice(0, 8)}]` : ""} ${ev.toolName} ${msg.clientDisplayPath ?? ""}`,
        );
      } else if (ev.kind === "tool.completed") {
        console.error(
          `[tool.done]${ev.subagentThreadId ? `[sub:${ev.subagentThreadId.slice(0, 8)}]` : ""} ${ev.toolName} status=${ev.status}`,
        );
      } else if (ev.kind === "subagent.updated") {
        console.error(`[subagent] ${ev.agentPath ?? ev.subagentThreadId} -> ${ev.status}`);
      }
    },
  });

  console.log(
    JSON.stringify(
      {
        status: result.status,
        finalText: result.finalText,
        traffic: client.trafficSnapshot(),
      },
      null,
      2,
    ),
  );

  await client.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
