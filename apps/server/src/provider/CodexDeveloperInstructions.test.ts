import * as NodeAssert from "node:assert/strict";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  it("keeps the initial context to runtime facts and enabled capability discovery", () => {
    const context = buildCodexAdditionalContext(
      { model: "fixture", reasoningEffort: "high" },
      { browser: true, device: true, homeWidgets: true, nativeSubagents: true },
    );
    expect(context).toMatchInlineSnapshot(`
      {
        "t3_code_runtime": {
          "kind": "application",
          "value": "<runtime_info>In case you're asked: you are running in T3 Code through the Codex harness, as fixture with high reasoning effort. Absolute Markdown links open files. Image syntax embeds images, video and audio.</runtime_info>",
        },
        "t3_code_tools": {
          "kind": "application",
          "value": "orchestrator_capabilities lists available providers, models and options. preview_status lists browser tabs. device_list lists available devices. t3_widget_set configures Home Screen widgets.",
        },
      }
    `);
    const minimal = buildCodexAdditionalContext({ model: "fixture" }, false);
    expect(minimal.t3_code_tools?.value).toBe(
      "orchestrator_capabilities lists available providers, models and options.",
    );
    expect(JSON.stringify([context, minimal])).not.toMatch(
      /\b(?:never|must|forbidden|prohibited)\b|do not|as a subagent|start no subagents|pull_request_linking/i,
    );
  });

  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});
