// oxlint-disable effecttsgo/node-builtin-import -- These integration fixtures create executable CLI scripts and inspect their files synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  discoverLocalCodexSkills,
  mapSharedSkillsToProviderSkills,
  mergeLocalAndSharedSkills,
} from "./RemoteSkillsCatalog.ts";
import { makeRemoteWorkspaceRuntime } from "../remote/remoteWorkspaceRuntime.ts";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("RemoteSkillsCatalog & Local MCP Target Resolution", () => {
  it("discovers local project & custom-home Codex skills and merges team-shared skills without duplicates", () => {
    const repo = makeTmp("t3-codex-skills-repo-");
    const subDir = NodePath.join(repo, "packages", "app");
    const customHome = makeTmp("t3-codex-home-");
    NodeFS.mkdirSync(NodePath.join(repo, ".git"), { recursive: true });
    NodeFS.mkdirSync(subDir, { recursive: true });

    const projSkillDir = NodePath.join(repo, ".agents", "skills", "deploy-check");
    NodeFS.mkdirSync(projSkillDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(projSkillDir, "SKILL.md"),
      "---\nname: deploy-check\ndescription: Verify release checklist\n---\n# Deploy Check\n",
      "utf8",
    );

    const homeSkillDir = NodePath.join(customHome, "skills", "personal-review");
    NodeFS.mkdirSync(homeSkillDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(homeSkillDir, "SKILL.md"),
      "---\nname: personal-review\ndescription: Local review rubric\n---\n# Review\n",
      "utf8",
    );

    const local = discoverLocalCodexSkills(subDir, customHome);
    expect(local.some((s) => s.name === "deploy-check" && s.scope === "project")).toBe(true);
    expect(local.some((s) => s.name === "personal-review" && s.scope === "user")).toBe(true);

    const shared = mapSharedSkillsToProviderSkills([
      {
        id: "sk_1",
        slug: "deploy-check",
        name: "Team Deploy Check",
        description: "Team override",
        engines: ["codex"],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "sk_2",
        slug: "team-security",
        name: "Team Security",
        description: "Org security rules",
        engines: ["codex", "claude"],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const merged = mergeLocalAndSharedSkills(local, shared);
    // Local project skill wins on slug collision; distinct team skill is appended cleanly
    const deployEntries = merged.filter((s) => s.name === "deploy-check");
    expect(deployEntries).toHaveLength(1);
    expect(deployEntries[0]?.scope).toBe("project");

    const teamEntry = merged.find((s) => s.name === "team-security");
    expect(teamEntry?.displayName).toBe("Team Security [Team]");
    expect(teamEntry?.scope).toBe("system");
  });

  it("maps enabled per-engine local HTTP & Stdio MCP servers to sanitized local-* route IDs", () => {
    const runtime = makeRemoteWorkspaceRuntime(undefined);
    runtime.setActiveRemoteLocalMcpServers([
      {
        id: "m1",
        slug: "My Postgres!",
        name: "Local PG",
        enabled: true,
        transport: "stdio",
        engines: ["codex", "claudeAgent"],
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-postgres"],
        env: { PGPASSWORD: "local-only-secret" },
      },
      {
        id: "m2",
        slug: "docs-http",
        name: "Docs",
        enabled: true,
        transport: "http",
        engines: ["antigravity"],
        url: "http://127.0.0.1:8787/mcp",
        headers: { Authorization: "Bearer local-key" },
      },
      {
        id: "m3",
        slug: "disabled-one",
        name: "Off",
        enabled: false,
        transport: "http",
        engines: ["codex", "claudeAgent", "antigravity"],
        url: "http://127.0.0.1:9999/mcp",
      },
    ]);

    const codexTargets = runtime.getActiveLocalMcpTargetsForDriver("codex");
    expect(Object.keys(codexTargets)).toEqual(["local-my-postgres"]);
    expect(codexTargets["local-my-postgres"]).toMatchObject({
      transport: "stdio",
      command: "npx",
      env: { PGPASSWORD: "local-only-secret" },
    });

    const agyTargets = runtime.getActiveLocalMcpTargetsForDriver("antigravity");
    expect(Object.keys(agyTargets)).toEqual(["local-docs-http"]);
    expect(agyTargets["local-docs-http"]).toMatchObject({
      transport: "http",
      url: "http://127.0.0.1:8787/mcp",
      headers: { Authorization: "Bearer local-key" },
    });
  });
});
