import type { QuotaLedgerFile } from "./quotaLedgerFormat.ts";

type Limits = { dailyTokenLimit: number; monthlyTokenLimit: number };
export type InflightMarker = { keyId?: string; startedAt?: string; reservedTokens?: number };
type Window = { label: string; limit: number; settled: number; reserved: number };

export function turnBudget(
  ledger: QuotaLedgerFile,
  markers: Iterable<InflightMarker>,
  global: Limits,
  key?: Limits & { keyId: string; name: string },
) {
  // Usage is charged on settlement. Outstanding turns also consume the new day's
  // capacity after a UTC rollover, even when they began in the previous window.
  let globalReservedTokens = 0;
  let keyReserved = 0;
  for (const marker of markers) {
    const reserved = marker.reservedTokens ?? 0;
    globalReservedTokens += reserved;
    if (key && marker.keyId === key.keyId) keyReserved += reserved;
  }
  const windows: Window[] = [];
  function include(label: string, limit: number, settled: number, reserved: number) {
    if (limit > 0) windows.push({ label, limit, settled, reserved });
  }
  include("Global daily", global.dailyTokenLimit, ledger.globalDayTokens, globalReservedTokens);
  include(
    "Global monthly",
    global.monthlyTokenLimit,
    ledger.globalMonthTokens,
    globalReservedTokens,
  );
  if (key) {
    include(
      `API Key "${key.name}" daily`,
      key.dailyTokenLimit,
      ledger.byKeyDay[key.keyId] ?? 0,
      keyReserved,
    );
    include(
      `API Key "${key.name}" monthly`,
      key.monthlyTokenLimit,
      ledger.byKeyMonth[key.keyId] ?? 0,
      keyReserved,
    );
  }
  const remaining = (entry: Window) => Math.max(0, entry.limit - entry.settled - entry.reserved);
  const availableTokens = windows.length ? Math.min(...windows.map(remaining)) : null;
  // Budget one 32K turn, capped at half the narrowest configured quota for small accounts.
  const fallback = Math.min(32_768, ...windows.map((entry) => Math.ceil(entry.limit / 2)));
  return {
    telemetry: {
      globalReservedTokens,
      reservedTokens: key ? keyReserved : globalReservedTokens,
      availableTokens,
    },
    plan(estimatedTokens?: number) {
      if (
        estimatedTokens !== undefined &&
        (!Number.isSafeInteger(estimatedTokens) || estimatedTokens <= 0)
      ) {
        throw new RangeError("Estimated token count must be a positive safe integer");
      }
      const requested = estimatedTokens ?? fallback;
      const exceeded = windows.find(
        (entry) =>
          remaining(entry) === 0 ||
          (requested > remaining(entry) && (estimatedTokens !== undefined || entry.reserved > 0)),
      );
      if (exceeded) {
        const { label, limit, settled, reserved } = exceeded;
        return {
          allowed: false as const,
          code: "QUOTA_EXCEEDED",
          message: `${label} token quota exceeded (limit ${limit}, settled ${settled}, reserved ${reserved}, requested ${requested})`,
        };
      }
      // A single unestimated turn may use the remaining balance.
      return { allowed: true as const, tokens: Math.min(requested, availableTokens ?? requested) };
    },
  };
}
