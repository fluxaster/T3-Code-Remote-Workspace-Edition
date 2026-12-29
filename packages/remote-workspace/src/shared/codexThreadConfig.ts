/**
 * STRICT ALLOWLIST of per-thread `config` keys accepted from Client T3 (Fixes P0-02!).
 * Strips ALL client-local MCP servers, local shell_environment_policy / env secrets,
 * features toggles, sandbox overrides, and host path settings before forwarding to the remote host.
 */
const ALLOWED_THREAD_CONFIG_KEYS = new Set<string>([
  "model",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "model_auto_compact_token_limit",
  "personality",
  "service_tier",
  "plan_mode_reasoning_effort",
  "hide_agent_reasoning",
  "show_raw_agent_reasoning",
]);

export const CODEX_AGENT_LIMITS = ["[agents]", "max_threads = 6", "max_depth = 1"] as const;
export const CODEX_T3_ROUTES = ["t3-code", "t3-code-direct"] as const;

function sanitizeStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out = val.filter(
    (x): x is string => typeof x === "string" && x.length > 0 && x.length <= 128,
  );
  return out.length > 0 ? out : undefined;
}

function sanitizeAsyncCompactionConfig(
  val: unknown,
): boolean | { enabled: boolean; model_async_compact_threshold_percent?: number } | undefined {
  if (typeof val === "boolean") return val;
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const rec = val as Record<string, unknown>;
  if (typeof rec.enabled !== "boolean") return undefined;
  const threshold = rec.model_async_compact_threshold_percent;
  if (threshold !== undefined) {
    if (
      typeof threshold !== "number" ||
      !Number.isFinite(threshold) ||
      threshold < 10 ||
      threshold > 99
    ) {
      return undefined;
    }
    return { enabled: rec.enabled, model_async_compact_threshold_percent: Math.round(threshold) };
  }
  return { enabled: rec.enabled };
}

function sanitizeSkillsConfig(
  val: unknown,
): { config: Array<{ name: string; enabled: boolean }> } | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const rawList = (val as Record<string, unknown>).config;
  if (!Array.isArray(rawList)) return undefined;
  const safeList: Array<{ name: string; enabled: boolean }> = [];
  for (const item of rawList.slice(0, 256)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || typeof rec.enabled !== "boolean") continue;
    const name = rec.name.trim();
    if (!name || name.length > 128 || /[\\/\0]/.test(name)) continue;
    safeList.push({ name, enabled: rec.enabled });
  }
  return safeList.length > 0 ? { config: safeList } : undefined;
}

export function sanitizeCodexThreadConfig(
  rawConfig: unknown,
  t3McpBridge?: { baseUrl: string; callbackSecret: string },
): Record<string, unknown> | undefined {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawConfig as Record<string, unknown>)) {
    if (ALLOWED_THREAD_CONFIG_KEYS.has(key)) {
      out[key] = val;
      continue;
    }
    // P1-03: Preserve strictly type-validated native T3 Codex feature/tool/compaction/skills configs
    if (
      (key === "tools.update_plan.enabled" ||
        key === "features.concurrent_reasoning_summaries" ||
        key === "suppress_unstable_features_warning") &&
      typeof val === "boolean"
    ) {
      out[key] = val;
      continue;
    }
    if (
      key === "mcp_optional_startup_grace_ms" &&
      typeof val === "number" &&
      Number.isFinite(val) &&
      val >= 0 &&
      val <= 60_000
    ) {
      out[key] = Math.round(val);
      continue;
    }
    if (key === "features.async_compaction") {
      const safeAsync = sanitizeAsyncCompactionConfig(val);
      if (safeAsync !== undefined) out[key] = safeAsync;
      continue;
    }
    if (key === "skills") {
      const safeSkills = sanitizeSkillsConfig(val);
      if (safeSkills !== undefined) out[key] = safeSkills;
      continue;
    }
    // Bridge ONLY T3's built-in loopback MCP servers ("t3-code" & "t3-code-direct") through Host's authenticated WS tunnel!
    if (
      t3McpBridge &&
      (key === "mcp_servers.t3-code" || key === "mcp_servers.t3-code-direct") &&
      val &&
      typeof val === "object" &&
      !Array.isArray(val)
    ) {
      const rec = val as Record<string, unknown>;
      const routeId = typeof rec.__t3McpBridgeRoute === "string" ? rec.__t3McpBridgeRoute : "";
      if (key !== `mcp_servers.${routeId}`) continue;
      const httpHeaders: Record<string, string> = {
        "X-T3RW-Secret": t3McpBridge.callbackSecret,
      };
      if (rec.__t3DirectTools === true || routeId === "t3-code-direct") {
        httpHeaders["X-T3-Direct-Tools"] = "1";
      }
      const disabledTools = sanitizeStringArray(rec.disabled_tools);
      const enabledTools = sanitizeStringArray(rec.enabled_tools);
      const omitToolsFrom = sanitizeStringArray(rec.omit_tools_from);
      out[key] = {
        url: `${t3McpBridge.baseUrl}/${encodeURIComponent(routeId)}`,
        http_headers: httpHeaders,
        // P1-10 + M7: Align tool timeout with native T3 65-minute Codex MCP deadline
        tool_timeout_sec: 3900,
        ...(disabledTools ? { disabled_tools: disabledTools } : {}),
        ...(enabledTools ? { enabled_tools: enabledTools } : {}),
        ...(omitToolsFrom ? { omit_tools_from: omitToolsFrom } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
