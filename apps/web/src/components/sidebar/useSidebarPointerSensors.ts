import { useSensor, useSensors } from "@dnd-kit/core";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { SidebarPointerSensor } from "../Sidebar.pointer";

export const SIDEBAR_DRAG_DISTANCE = 6;

type SensorHandlers = Pick<
  Required<ConstructorParameters<typeof SidebarPointerSensor>[0]["options"]>,
  "onAttach" | "onFinish" | "onMove" | "onDrop"
>;

export function useSidebarPointerSensors(handlers: SensorHandlers) {
  const onAttach = useStableCallback(handlers.onAttach);
  const onFinish = useStableCallback(handlers.onFinish);
  const onMove = useStableCallback(handlers.onMove);
  const onDrop = useStableCallback(handlers.onDrop);
  // A new sensor options object invalidates every sortable row, even outside a drag.
  const [options] = useState(() => ({
    distance: SIDEBAR_DRAG_DISTANCE,
    onAttach,
    onFinish,
    onMove,
    onDrop,
    commitReleasePosition: true,
  }));
  return useSensors(useSensor(SidebarPointerSensor, options));
}
