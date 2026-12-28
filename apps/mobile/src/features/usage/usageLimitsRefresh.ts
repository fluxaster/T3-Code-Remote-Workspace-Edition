import { createLimitsRefreshAtoms } from "@t3tools/client-runtime/state/usage";
import { serverEnvironment } from "../../state/server";

export const { refreshEnvironmentLimits, limitsAutoRefreshSetAtom, limitsRefreshFailuresAtom } =
  createLimitsRefreshAtoms(serverEnvironment);
