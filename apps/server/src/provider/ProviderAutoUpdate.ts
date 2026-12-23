import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as KeepAwake from "../background/KeepAwake.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { machineHasWork, workLease } from "./providerMaintenanceCommandCoordinator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const DAY_MS = 86_400_000;

/** Per installation: its latest release, when it may next be installed, and attempts so far. */
export type SeenReleases = Map<string, { version: string; installAt: number; attempts: number }>;

export const sweep = Effect.fn("ProviderAutoUpdate.sweep")(function* (
  _machineBusy: Effect.Effect<boolean>,
  _seen: SeenReleases,
) {
  // Automatic background provider CLI updates are disabled in T3 Code Remote Workspace Edition.
  return;
});

// Automatic provider background updates are disabled in T3 Code Remote Workspace Edition (no idle 30m polling loop; fixes P2-01).
export const layer = Layer.empty;
