import { describe, expect, it } from "vite-plus/test";
import {
  makeProviderSettingsSchema,
  ProviderDriverKind,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { providerClients } from "./providerDriverMeta";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
} from "./ProviderSettingsForm";
import { groupProviderSettingsFields } from "./providerSettingsGroups";

describe("ProviderSettingsForm helpers", () => {
  it("links the Bitbucket API token description to token creation with the required scopes", () => {
    const settingsSchema = sourceControlClients.get("bitbucket").settings;
    if (settingsSchema === undefined) throw new Error("Bitbucket has no settings schema");
    const field = deriveProviderSettingsFields({ settingsSchema }).find(
      (candidate) => candidate.key === "apiToken",
    );
    const link = field?.descriptionLink;
    if (link === undefined) throw new Error("The API token description has no creation link");
    const url = new URL(link.href);

    expect(field).toMatchObject({
      control: "password",
      secret: true,
      description: "Reaches every repository your Atlassian account can.",
    });
    expect(link.label).toBe("Create an API token");
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://id.atlassian.com/manage-profile/security/api-tokens",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      autofillToken: "",
      appId: "bitbucket",
      expiryDays: "30",
      selectedScopes: JSON.stringify([
        "read:user:bitbucket",
        "read:workspace:bitbucket",
        "read:repository:bitbucket",
        "write:repository:bitbucket",
        "admin:repository:bitbucket",
        "read:pullrequest:bitbucket",
        "write:pullrequest:bitbucket",
        "read:pipeline:bitbucket",
        "write:pipeline:bitbucket",
      ]),
    });
  });

  it("keeps every masked field as a stored secret and offers a reference only where typed so", () => {
    const settingsSchema = makeProviderSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "password" } }),
      ),
      apiKey: SettingsSecretValue,
    });

    expect(
      deriveProviderSettingsFields({ settingsSchema }).map(
        ({ key, secret, acceptsSecretReference }) => ({ key, secret, acceptsSecretReference }),
      ),
    ).toEqual([
      { key: "token", secret: true, acceptsSecretReference: undefined },
      { key: "apiKey", secret: true, acceptsSecretReference: true },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = providerClients.get(ProviderDriverKind.make("opencode"));
    expect(opencode).toBeDefined();

    const serverUrl = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("does not store a text value its field's schema rejects on Claude or Codex autoCompactWindow", () => {
    for (const driver of ["claudeAgent", "codex"] as const) {
      const definition = providerClients.get(ProviderDriverKind.make(driver));
      expect(definition).toBeDefined();
      const autoCompactWindow = deriveProviderSettingsFields(definition!).find(
        (field) => field.key === "autoCompactWindow",
      );
      expect(autoCompactWindow).toBeDefined();
      expect(autoCompactWindow?.description).toBe(
        "Compact after 100,000 to 1,000,000 tokens. Leave empty to use the provider's default.",
      );

      for (const invalid of ["300k", "50000"]) {
        expect(
          nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, invalid),
        ).toEqual({ launchArgs: "--x" });
      }
      expect(
        nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, "300000"),
      ).toEqual({ launchArgs: "--x", autoCompactWindow: "300000" });
    }
  });

  it("puts remoteExecutionMode first and isolates local vs remote fields cleanly across Codex, Claude, and Antigravity", () => {
    const codex = providerClients.get(ProviderDriverKind.make("codex"))!;
    const claude = providerClients.get(ProviderDriverKind.make("claudeAgent"))!;
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"))!;

    // Remote mode hides all local CLI paths & launchArgs even when historical values exist.
    const codexRemoteKeys = deriveProviderSettingsFields(codex, {
      remoteExecutionMode: "remote",
      binaryPath: "/usr/local/bin/codex",
      homePath: "~/.codex-custom",
      shadowHomePath: "~/.codex-shadow",
      launchArgs: "--strict-config",
    }).map((field) => field.key);
    expect(codexRemoteKeys[0]).toBe("remoteExecutionMode");
    expect(codexRemoteKeys).toContain("autoCompactWindow");
    expect(codexRemoteKeys).toContain("remoteWorkspaceUrl");
    expect(codexRemoteKeys).not.toContain("binaryPath");
    expect(codexRemoteKeys).not.toContain("homePath");
    expect(codexRemoteKeys).not.toContain("shadowHomePath");
    expect(codexRemoteKeys).not.toContain("launchArgs");

    // Switching back to local restores local CLI fields and hides all remote fields cleanly.
    const codexLocalKeys = deriveProviderSettingsFields(codex, {
      remoteExecutionMode: "local",
      remoteWorkspaceUrl: "https://host.example.com",
      remotePairingToken: "t3sk_secret",
    }).map((field) => field.key);
    expect(codexLocalKeys[0]).toBe("remoteExecutionMode");
    expect(codexLocalKeys).toContain("binaryPath");
    expect(codexLocalKeys).toContain("autoCompactWindow");
    expect(codexLocalKeys).not.toContain("remoteWorkspaceUrl");
    expect(codexLocalKeys).not.toContain("remoteSyncLocalSkills");

    const claudeRemoteKeys = deriveProviderSettingsFields(claude, {
      remoteExecutionMode: "remote",
      binaryPath: "/usr/local/bin/claude",
      homePath: "~/.claude-work",
      launchArgs: "--chrome",
    }).map((field) => field.key);
    expect(claudeRemoteKeys[0]).toBe("remoteExecutionMode");
    expect(claudeRemoteKeys).toContain("autoCompactWindow");
    expect(claudeRemoteKeys).toContain("idleCompaction");
    expect(claudeRemoteKeys).toContain("idleCompactionMinTokens");
    expect(claudeRemoteKeys).not.toContain("binaryPath");
    expect(claudeRemoteKeys).not.toContain("homePath");
    expect(claudeRemoteKeys).not.toContain("launchArgs");

    // Antigravity transitively hides authMethod AND dependent apiKey/gcpProject/gcpLocation in remote mode.
    const agyRemoteKeys = deriveProviderSettingsFields(antigravity, {
      remoteExecutionMode: "remote",
      authMethod: "agent-platform",
      apiKey: "secret-key",
      gcpProject: "demo-project",
      gcpLocation: "us-central1",
      binaryPath: "/usr/local/bin/agy",
    }).map((field) => field.key);
    expect(agyRemoteKeys[0]).toBe("remoteExecutionMode");
    expect(agyRemoteKeys).toContain("remoteWorkspaceUrl");
    expect(agyRemoteKeys).not.toContain("authMethod");
    expect(agyRemoteKeys).not.toContain("apiKey");
    expect(agyRemoteKeys).not.toContain("gcpProject");
    expect(agyRemoteKeys).not.toContain("gcpLocation");
    expect(agyRemoteKeys).not.toContain("binaryPath");
  });

  it("groups Codex/Claude/Antigravity settings into clean subsections and keeps unconfigured remote connection expanded (P1-04)", () => {
    const codex = providerClients.get(ProviderDriverKind.make("codex"))!;
    // Missing remoteWorkspaceUrl must stay expanded even when another instance configured unified host.
    const remoteEmptyConfig = { remoteExecutionMode: "remote" };
    const remoteFields = deriveProviderSettingsFields(codex, remoteEmptyConfig);

    const unconfiguredGroups = groupProviderSettingsFields(remoteFields, remoteEmptyConfig, {
      hasUnifiedRemoteHost: true,
    });
    expect(unconfiguredGroups?.map((group) => group.id)).toEqual([
      "execution",
      "remoteConnection",
      "contextCompaction",
      "localExtensions",
    ]);
    const unconfiguredRemoteGroup = unconfiguredGroups?.find((g) => g.id === "remoteConnection");
    expect(unconfiguredRemoteGroup?.collapsibleRemoteOverride).toBe(false);
    expect(unconfiguredRemoteGroup?.hasRemoteOverrideValues).toBe(false);

    // Instance matching unified host URL and carrying a saved key collapses cleanly (R17-P2-09).
    const remoteConfiguredConfig = {
      remoteExecutionMode: "remote",
      remoteWorkspaceUrl: "wss://host.example/ws",
      remotePairingToken: "t3sk_sample",
    };
    const configuredGroups = groupProviderSettingsFields(
      deriveProviderSettingsFields(codex, remoteConfiguredConfig),
      remoteConfiguredConfig,
      { hasUnifiedRemoteHost: true, unifiedRemoteHostUrl: "https://host.example" },
    );
    const configuredRemoteGroup = configuredGroups?.find((g) => g.id === "remoteConnection");
    expect(configuredRemoteGroup?.collapsibleRemoteOverride).toBe(true);
    expect(configuredRemoteGroup?.hasRemoteOverrideValues).toBe(true);

    // A different host URL or missing pairing token must stay expanded (R17-P2-09).
    const differentHostConfig = {
      remoteExecutionMode: "remote",
      remoteWorkspaceUrl: "wss://other.example/ws",
    };
    const differentHostGroups = groupProviderSettingsFields(
      deriveProviderSettingsFields(codex, differentHostConfig),
      differentHostConfig,
      { hasUnifiedRemoteHost: true, unifiedRemoteHostUrl: "https://host.example" },
    );
    expect(
      differentHostGroups?.find((g) => g.id === "remoteConnection")?.collapsibleRemoteOverride,
    ).toBe(false);

    // Subpath prefix on same host matches cleanly via shared browser URL normalizer (R18-P2-05).
    const subpathConfig = {
      remoteExecutionMode: "remote",
      remoteWorkspaceUrl: "wss://one.invalid/t3/ws",
      remotePairingToken: "t3sk_sample",
    };
    expect(
      groupProviderSettingsFields(
        deriveProviderSettingsFields(codex, subpathConfig),
        subpathConfig,
        { hasUnifiedRemoteHost: true, unifiedRemoteHostUrl: "https://one.invalid/t3" },
      )?.find((g) => g.id === "remoteConnection")?.collapsibleRemoteOverride,
    ).toBe(true);

    // Invalid unified host URL (e.g. "wss://" or non-loopback http://) must NEVER collapse (R19-P2-04).
    expect(
      groupProviderSettingsFields(
        deriveProviderSettingsFields(codex, subpathConfig),
        subpathConfig,
        { hasUnifiedRemoteHost: true, unifiedRemoteHostUrl: "wss://" },
      )?.find((g) => g.id === "remoteConnection")?.collapsibleRemoteOverride,
    ).toBe(false);
    expect(
      groupProviderSettingsFields(
        deriveProviderSettingsFields(codex, subpathConfig),
        subpathConfig,
        { hasUnifiedRemoteHost: true, unifiedRemoteHostUrl: "http://remote.invalid" },
      )?.find((g) => g.id === "remoteConnection")?.collapsibleRemoteOverride,
    ).toBe(false);

    // Local mode omits remoteConnection and localExtensions cleanly.
    const localConfig = { remoteExecutionMode: "local" };
    const localGroups = groupProviderSettingsFields(
      deriveProviderSettingsFields(codex, localConfig),
      localConfig,
      { hasUnifiedRemoteHost: true },
    );
    expect(localGroups?.map((group) => group.id)).toEqual([
      "execution",
      "localCli",
      "contextCompaction",
    ]);

    // Non-remote providers (e.g. OpenCode) keep flat rendering (`null`).
    const opencode = providerClients.get(ProviderDriverKind.make("opencode"))!;
    expect(groupProviderSettingsFields(deriveProviderSettingsFields(opencode, {}), {})).toBeNull();
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});

describe("toCommandArgumentRows", () => {
  it("keeps row ids across an outside edit unless a duplicate value lost a copy", () => {
    const rows = toCommandArgumentRows(["--a", "--b", "--x", "--x"]);
    const ids = rows.map((row) => row.id);

    expect(toCommandArgumentRows(["--b", "--x", "--x"], rows).map((row) => row.id)).toEqual(
      ids.slice(1),
    );
    const afterDuplicateRemoved = toCommandArgumentRows(["--a", "--b", "--x"], rows);
    expect(afterDuplicateRemoved.map((row) => row.id).slice(0, 2)).toEqual(ids.slice(0, 2));
    expect(ids).not.toContain(afterDuplicateRemoved[2]!.id);
  });
});
