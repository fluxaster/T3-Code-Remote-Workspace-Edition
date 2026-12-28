import { buildAttachedThreadIndex } from "@t3tools/client-runtime/state/attached-threads";
import { Atom } from "effect/reactivity";
import { environmentThreadShells } from "~/state/threads";

export const attachedShellIndexAtom = Atom.make((get) =>
  buildAttachedThreadIndex(get(environmentThreadShells.quietThreadShellsAtom)),
).pipe(Atom.withLabel("web-attached-shell-index"));
