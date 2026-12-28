import {
  tokenGenerationRate,
  type ThreadThroughputTelemetry,
} from "@t3tools/client-runtime/state/conversation-usage";
import { useEffect, useEffectEvent, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

export function useTokenThroughput(
  telemetry: ThreadThroughputTelemetry | null | undefined,
  visible: boolean,
) {
  const owner = useOwnerWindow();
  const key =
    visible && telemetry?.isWorking && !telemetry.waitingForTool ? telemetry.sampleKey : null;
  const [sample, setSample] = useState<{ key: string; value: number | null } | null>(null);
  const tick = useEffectEvent((sampleKey: string) => {
    if (key !== sampleKey || !telemetry) return;
    const elapsed = Date.now() - telemetry.workStartedAtMs;
    setSample({
      key: sampleKey,
      value: tokenGenerationRate(telemetry.latestTurnOutputTokens, elapsed),
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind one local timer to the visible provider turn.
  useEffect(() => {
    if (!key) return;
    const timer = owner.setInterval(() => tick(key), 500);
    return () => owner.clearInterval(timer);
  }, [key, owner]);
  if (!visible || !telemetry || telemetry.waitingForTool) return null;
  if (!telemetry.isWorking) {
    return tokenGenerationRate(telemetry.latestTurnOutputTokens, telemetry.latestTurnDurationMs);
  }
  return sample?.key === key ? sample.value : null;
}
