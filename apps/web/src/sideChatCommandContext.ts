import { createContext, use, type RefObject } from "react";

export interface SideChatCommand {
  readonly threadKey: string | null;
  readonly toggle: () => void;
}

export const SideChatCommandContext = createContext<RefObject<SideChatCommand | null> | null>(null);

export function useSideChatCommand() {
  return use(SideChatCommandContext);
}
