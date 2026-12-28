import { createLimitsRefreshAtoms } from "@t3tools/client-runtime/state/usage";
import { serverEnvironment } from "../../state/server.ts";

export { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
export const { refreshEnvironmentLimits, limitsAutoRefreshSetAtom, limitsRefreshFailuresAtom } =
  createLimitsRefreshAtoms(serverEnvironment);
