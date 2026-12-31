import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";

export const MAX_CUSTOM_REMOTE_ENDPOINTS = 10;

const LOOPBACK_IPV4_MAPPED_HEX_RE = /^\[::ffff:(?:7f[\da-f]{2}:[\da-f]{1,4}|0:0)\]$/iu;
const LOCALHOST_DOMAIN_RE = /(?:^|\.)localhost\.?$/iu;

function isForbiddenRemoteHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (normalized.length === 0) return true;
  if (normalized.includes("*")) return true;
  if (isLocalLoopbackHost(normalized) || isWildcardHost(normalized)) return true;
  if (LOCALHOST_DOMAIN_RE.test(normalized)) return true;
  if (LOOPBACK_IPV4_MAPPED_HEX_RE.test(normalized)) return true;
  return false;
}

export interface NormalizeCustomRemoteEndpointOptions {
  /** When true, only https:// (and wss:// normalized to https://) is accepted. */
  readonly requireHttps?: boolean;
}

/**
 * Normalizes a user-configured self-hosted remote control endpoint (direct IP or domain).
 * Accepts http(s):// or ws(s):// (or https/wss only when `requireHttps` is true),
 * strips paths/queries/fragments, and rejects loopback, wildcard, port-0, or credential-bearing URLs.
 */
export function normalizeCustomRemoteEndpointUrl(
  rawValue: string,
  options: NormalizeCustomRemoteEndpointOptions = {},
): string | null {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return null;
  }

  if (parsed.port === "0") {
    return null;
  }

  if (parsed.protocol === "ws:") {
    parsed.protocol = "http:";
  } else if (parsed.protocol === "wss:") {
    parsed.protocol = "https:";
  }

  if (options.requireHttps) {
    if (parsed.protocol !== "https:") return null;
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (isForbiddenRemoteHost(parsed.hostname)) {
    return null;
  }

  return parsed.origin;
}

export function normalizeCustomRemoteEndpointUrls(
  rawValues: ReadonlyArray<string>,
  options: NormalizeCustomRemoteEndpointOptions & { readonly maxCount?: number } = {},
): readonly string[] {
  const maxCount = options.maxCount ?? MAX_CUSTOM_REMOTE_ENDPOINTS;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawValue of rawValues) {
    const url = normalizeCustomRemoteEndpointUrl(rawValue, options);
    if (url === null || seen.has(url)) continue;
    seen.add(url);
    normalized.push(url);
    if (normalized.length >= maxCount) break;
  }
  return normalized;
}

export interface ParsedCustomRemoteEndpointsInput {
  readonly urls: readonly string[];
  readonly invalidEntries: readonly string[];
  readonly overflowEntries: readonly string[];
}

export function parseCustomRemoteEndpointsInput(
  rawText: string,
  options: NormalizeCustomRemoteEndpointOptions & { readonly maxCount?: number } = {},
): ParsedCustomRemoteEndpointsInput {
  const maxCount = options.maxCount ?? MAX_CUSTOM_REMOTE_ENDPOINTS;
  const tokens = rawText
    .split(/[\r\n,]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const seen = new Set<string>();
  const urls: string[] = [];
  const invalidEntries: string[] = [];
  const overflowEntries: string[] = [];

  for (const token of tokens) {
    const normalized = normalizeCustomRemoteEndpointUrl(token, options);
    if (normalized === null) {
      invalidEntries.push(token);
      continue;
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (urls.length >= maxCount) {
      overflowEntries.push(normalized);
      continue;
    }
    urls.push(normalized);
  }

  return { urls, invalidEntries, overflowEntries };
}
