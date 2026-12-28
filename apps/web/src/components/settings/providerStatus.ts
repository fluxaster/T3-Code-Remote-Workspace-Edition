import type {
  ServerProvider,
  ServerProviderVersionAdvisory,
  ServerProviderCompatibilityAdvisory,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { welcomeAgentState } from "../../onboarding/welcomePage.logic";

export const PROVIDER_STATUS_STYLES = {
  disabled: {
    dot: "bg-muted-foreground/50",
  },
  error: {
    dot: "bg-destructive",
  },
  neutral: {
    dot: "bg-muted-foreground",
  },
  ready: {
    dot: "bg-success",
  },
  warning: {
    dot: "bg-warning",
  },
} as const;

export type ProviderStatusKey = keyof typeof PROVIDER_STATUS_STYLES;

/** The server names a custom endpoint in English; other auth labels are product or plan names. */
export function providerAuthLabel(
  auth: Pick<ServerProvider["auth"], "label" | "type">,
  resolve: MessageResolver = mSource,
): string | undefined {
  if (auth.type === "customEndpoint") return resolve(msg("Custom API endpoint"));
  return auth.label ?? auth.type;
}

const REMOTE_HOST_UNREACHABLE_CODE_RE = /^\[remote_host_unreachable\](?:\s+(.*))?$/s;
const REMOTE_CLAUDE_UNAVAILABLE_CODE_RE = /^\[remote_claude_unavailable:([^\]]+)\](?:\s+(.*))?$/s;
const LEGACY_REMOTE_HOST_UNREACHABLE_RE =
  /^(?:Remote Workspace Host unreachable:\s*(.+)|Could not connect to Remote Workspace Host \(([^)]+)\):\s*(.+)|Could not reach Remote Workspace Host for Antigravity:\s*(.+))$/s;
const LEGACY_REMOTE_CLAUDE_UNAVAILABLE_RE =
  /^Remote Claude on (.+) is unavailable until the remote host is ready\.$/;

/**
 * Localizes structured remote provider status codes (and legacy plain-English remote failure
 * strings) while preserving any raw technical diagnostics so users can inspect or copy them.
 */
export function localizeProviderMessage(
  rawMessage: string | null | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  const trimmed = rawMessage?.trim();
  if (!trimmed) return null;

  const unreachableCode = REMOTE_HOST_UNREACHABLE_CODE_RE.exec(trimmed);
  if (unreachableCode) {
    const detail = unreachableCode[1]?.trim();
    return detail
      ? resolve(msg`Remote Workspace Host is unreachable (${{ detail }})`)
      : resolve(msg("Remote Workspace Host is unreachable."));
  }

  const unavailableCode = REMOTE_CLAUDE_UNAVAILABLE_CODE_RE.exec(trimmed);
  if (unavailableCode) {
    const host = unavailableCode[1]!.trim();
    const detail = unavailableCode[2]?.trim();
    return detail
      ? resolve(msg`Remote Claude on ${{ host }} is unavailable: ${{ detail }}`)
      : resolve(msg`Remote Claude on ${{ host }} is unavailable until the remote host is ready.`);
  }

  const legacyUnreachable = LEGACY_REMOTE_HOST_UNREACHABLE_RE.exec(trimmed);
  if (legacyUnreachable) {
    const detail = (
      legacyUnreachable[1] ??
      (legacyUnreachable[2] && legacyUnreachable[3]
        ? `${legacyUnreachable[2]}: ${legacyUnreachable[3]}`
        : undefined) ??
      legacyUnreachable[4]
    )?.trim();
    return detail
      ? resolve(msg`Remote Workspace Host is unreachable (${{ detail }})`)
      : resolve(msg("Remote Workspace Host is unreachable."));
  }

  const legacyClaudeUnavailable = LEGACY_REMOTE_CLAUDE_UNAVAILABLE_RE.exec(trimmed);
  if (legacyClaudeUnavailable) {
    const host = legacyClaudeUnavailable[1]!.trim();
    return resolve(
      msg`Remote Claude on ${{ host }} is unavailable until the remote host is ready.`,
    );
  }

  if (trimmed === "Claude is disabled in T3 Code settings.") {
    return resolve(msg("Claude is disabled in T3 Code settings."));
  }

  return trimmed;
}

// Antigravity's local health check verifies installation, not Google sign-in.
// API-key and Agent Platform warnings still need attention.
export function isAntigravitySignInUnchecked(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.auth.status === "unknown" &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

export function getProviderStatusKey(provider: ServerProvider | undefined): ProviderStatusKey {
  if (provider && !provider.enabled) return "disabled";
  if (provider && isAntigravitySignInUnchecked(provider)) return "neutral";
  return provider?.status ?? "warning";
}

export function getProviderSummary(
  provider: ServerProvider | undefined,
  resolve: MessageResolver = mSource,
) {
  if (!provider) {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: resolve(
        msg("Waiting for the server to report installation and authentication details."),
      ),
    };
  }
  const localizedMessage = localizeProviderMessage(provider.message, resolve);
  if (!provider.enabled || provider.status === "disabled") {
    return {
      headline: resolve(msg({ context: "provider status" })`Disabled`),
      detail:
        localizedMessage ??
        resolve(msg("This provider is installed but disabled for new sessions in T3 Code.")),
    };
  }
  if (welcomeAgentState(provider, null) === "checking") {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: localizedMessage,
    };
  }
  if (!provider.installed) {
    return {
      headline: resolve(msg({ context: "provider status, CLI is missing" })`Not found`),
      detail: localizedMessage ?? resolve(msg("CLI not detected on PATH.")),
    };
  }
  if (provider.auth.status === "unauthenticated") {
    const authLabel = providerAuthLabel(provider.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Not authenticated · ${{ method: authLabel }}`)
        : resolve(msg("Not authenticated")),
      detail: localizedMessage,
    };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return {
      headline: resolve(msg("Installed · Sign-in not checked")),
      detail: localizedMessage,
    };
  }
  if (provider.status === "warning") {
    return {
      headline: resolve(msg("Needs attention")),
      detail:
        localizedMessage ??
        resolve(msg("The provider is installed, but the server could not fully verify it.")),
    };
  }
  if (provider.status === "error") {
    return {
      headline: resolve(msg({ context: "provider status" })`Unavailable`),
      detail: localizedMessage ?? resolve(msg("The provider failed its startup checks.")),
    };
  }
  if (provider.auth.status === "authenticated") {
    const authLabel = providerAuthLabel(provider.auth, resolve);
    return {
      headline: authLabel
        ? resolve(msg`Authenticated · ${{ method: authLabel }}`)
        : resolve(msg("Authenticated")),
      detail: localizedMessage,
    };
  }
  return {
    headline: resolve(msg({ context: "provider status" })`Available`),
    detail: localizedMessage,
  };
}

export function getProviderVersionLabel(version: string | null | undefined) {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

const COMPATIBILITY_TITLES = {
  graceful: msg("Limited support"),
  unsupported: msg("Unsupported version"),
  broken: msg("Known broken version"),
} as const;

export function getProviderVersionAdvisoryPresentation(
  advisory: ServerProviderVersionAdvisory | undefined,
  compatibility?: ServerProviderCompatibilityAdvisory | undefined,
  showCompatibility = true,
  resolve: MessageResolver = mSource,
): {
  readonly title: string;
  readonly detail: string;
  readonly updateCommand: string | null;
  readonly emphasis: "normal" | "strong";
  readonly targetVersion: string | null;
} | null {
  const latestIsIncompatible =
    compatibility?.latestVersionStatus === "broken" ||
    compatibility?.latestVersionStatus === "unsupported";
  if (
    showCompatibility &&
    compatibility &&
    (compatibility.status === "graceful" ||
      compatibility.status === "unsupported" ||
      compatibility.status === "broken")
  ) {
    const targetVersion = compatibility.recommendedVersion;
    const recommendation = getProviderVersionLabel(targetVersion) ?? compatibility.recommendedRange;
    // Latest package versions cannot be updated into recommendations requiring another package.
    const isAlreadyLatest = advisory?.status === "current";
    return {
      title: resolve(COMPATIBILITY_TITLES[compatibility.status]),
      detail:
        compatibility.message ??
        (recommendation
          ? resolve(msg`Use ${{ version: recommendation }} for full support.`)
          : resolve(msg("Update for full support."))),
      updateCommand:
        targetVersion || latestIsIncompatible || isAlreadyLatest
          ? null
          : (advisory?.updateCommand ?? null),
      emphasis: compatibility.status === "graceful" ? "normal" : "strong",
      targetVersion,
    };
  }
  if (
    !advisory ||
    advisory.status === "current" ||
    advisory.status === "unknown" ||
    latestIsIncompatible
  ) {
    return null;
  }

  const version = advisory.latestVersion;
  const versionLabel = getProviderVersionLabel(version);

  return {
    title: resolve(msg("Update available")),
    detail:
      advisory.message ??
      (versionLabel
        ? resolve(msg`Update available: install ${{ version: versionLabel }}.`)
        : resolve(msg("Update available: install the latest provider version."))),
    updateCommand: advisory.updateCommand,
    emphasis: "normal" as const,
    targetVersion: null,
  };
}

// npm can install a launcher without its platform package; the launcher then reports this.
const MISSING_PLATFORM_PACKAGE = "Missing optional dependency";

export function getProviderReinstallCommand(provider: ServerProvider | undefined) {
  const advisory = provider?.versionAdvisory;
  if (
    !provider?.installed ||
    provider.status !== "error" ||
    provider.version ||
    !provider.message?.includes(MISSING_PLATFORM_PACKAGE) ||
    provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
    provider.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
    advisory?.canUpdate !== true ||
    !advisory.updateCommand
  ) {
    return null;
  }
  return advisory.updateCommand;
}
