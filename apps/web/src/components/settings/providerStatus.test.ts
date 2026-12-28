import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";
import deCatalog from "../../i18n/translations/de.json";
import zhCatalog from "../../i18n/translations/zh.json";

import type { MessageResolver } from "../../i18n/messages";
import {
  getProviderSummary,
  getProviderVersionAdvisoryPresentation,
  localizeProviderMessage,
} from "./providerStatus";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not authenticated",
      detail: "Run codex login.",
    });
  });

  it("localizes structured remote host failure codes and legacy English prefixes while preserving technical details (P2-26)", () => {
    const resolvedByZh: string[] = [];
    const zhResolver = ((encoded: Parameters<typeof mSource>[0]) => {
      const source = mSource(encoded) ?? "";
      resolvedByZh.push(source);
      const unreachableWithDetail = /^Remote Workspace Host is unreachable \((.*)\)$/s.exec(source);
      if (unreachableWithDetail) {
        return `无法连接到远端工作区主机（${unreachableWithDetail[1]}）`;
      }
      if (source === "Remote Workspace Host is unreachable.") {
        return "无法连接到远端工作区主机。";
      }
      const claudeUnavailableWithDetail = /^Remote Claude on (.+) is unavailable: (.*)$/s.exec(
        source,
      );
      if (claudeUnavailableWithDetail) {
        return `主机 ${claudeUnavailableWithDetail[1]} 上的远端 Claude 暂不可用：${claudeUnavailableWithDetail[2]}`;
      }
      const claudeUnavailable =
        /^Remote Claude on (.+) is unavailable until the remote host is ready\.$/.exec(source);
      if (claudeUnavailable) {
        return `主机 ${claudeUnavailable[1]} 上的远端 Claude 暂不可用，请等待远端主机就绪。`;
      }
      if (source === "Unavailable") {
        return "不可用";
      }
      return source;
    }) as MessageResolver;

    expect(
      localizeProviderMessage(
        "[remote_host_unreachable] connect ECONNREFUSED 127.0.0.1:8787",
        zhResolver,
      ),
    ).toBe("无法连接到远端工作区主机（connect ECONNREFUSED 127.0.0.1:8787）");
    expect(localizeProviderMessage("Remote Workspace Host unreachable: timeout", zhResolver)).toBe(
      "无法连接到远端工作区主机（timeout）",
    );
    expect(
      localizeProviderMessage(
        "[remote_claude_unavailable:lab-host] Remote Claude requires verified egress proxy",
        zhResolver,
      ),
    ).toBe("主机 lab-host 上的远端 Claude 暂不可用：Remote Claude requires verified egress proxy");
    expect(localizeProviderMessage("[remote_claude_unavailable:lab-host]", zhResolver)).toBe(
      "主机 lab-host 上的远端 Claude 暂不可用，请等待远端主机就绪。",
    );
    expect(
      getProviderSummary(
        {
          ...provider,
          status: "error",
          message: "[remote_host_unreachable] EHOSTUNREACH",
        },
        zhResolver,
      ),
    ).toEqual({
      headline: "不可用",
      detail: "无法连接到远端工作区主机（EHOSTUNREACH）",
    });
    expect(resolvedByZh.length).toBeGreaterThanOrEqual(6);

    // Confirm real zh and de catalogs provide localized entries for the remote failure templates.
    expect(JSON.stringify(zhCatalog["c3ee9d610e370cd6"])).toContain("无法连接到远端工作区主机");
    expect(JSON.stringify(deCatalog["c3ee9d610e370cd6"])).toContain(
      "Remote-Workspace-Host nicht erreichbar",
    );
  });
});

it("does not suggest copying a command that installs an incompatible latest version", () => {
  const advisory = {
    status: "behind_latest" as const,
    currentVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "supported" as const,
    latestVersionStatus: "broken" as const,
    message: null,
    recommendedRange: null,
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, { ...compatibility, status: "broken" }, false),
  ).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, {
      ...compatibility,
      latestVersionStatus: "supported",
    }),
  ).not.toBeNull();
});

it("shows compatibility in the version popover even when the installed version is current", () => {
  const advisory = {
    status: "current" as const,
    currentVersion: "2.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "broken" as const,
    latestVersionStatus: "broken" as const,
    message: "This version drops turns. Use 1.9.0.",
    recommendedRange: null,
    recommendedVersion: "1.9.0",
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Known broken version",
    detail: compatibility.message,
    updateCommand: null,
    emphasis: "strong",
    targetVersion: "1.9.0",
  });
  expect(
    getProviderVersionAdvisoryPresentation(undefined, {
      ...compatibility,
      status: "graceful",
      recommendedVersion: null,
      recommendedRange: ">=2.1.0",
      message: null,
    }),
  ).toEqual({
    title: "Limited support",
    detail: "Use >=2.1.0 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
});
