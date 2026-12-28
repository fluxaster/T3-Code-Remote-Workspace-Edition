import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ComponentType } from "react";

export interface ThreadPopoutChat {
  readonly ChatView: ComponentType<ScopedThreadRef & { readonly routeKind: "server" }>;
  readonly ensurePierreIconSprite: (target: Document) => void;
}

export type LoadThreadPopoutChat = () => Promise<ThreadPopoutChat>;
