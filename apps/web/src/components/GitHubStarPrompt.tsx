import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import {
  GITHUB_STAR_PROMPT_DISMISSED_KEY,
  isStarPromptDismissed,
  starPromptServersToStamp,
  type StarPromptServer,
} from "@t3tools/client-runtime/github-star-prompt";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { environmentCatalog } from "../connection/catalog";
import {
  getLocalStorageItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
} from "../hooks/useLocalStorage";
import {
  getClientSettings,
  isClientSettingsHydrated,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";

const DISMISSED_KEY = GITHUB_STAR_PROMPT_DISMISSED_KEY;

const starPromptServersAtom = Atom.make((get): ReadonlyArray<StarPromptServer> =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].map((environmentId) => ({
    environmentId,
    generation: Option.match(AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))), {
      onNone: () => null,
      onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
    }),
    dismissed:
      get(serverEnvironment.settingsValueAtom(environmentId))?.githubStarPromptDismissed ?? null,
    canWriteSettings: sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthSettingsWriteScope,
    ),
  })),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-github-star-prompt-servers"));

// Holds the dismissal when no store can save it.
let dismissedThisSession = false;
let clientSettingsWriteInFlight = false;
// One write per connection: a server too old to know the field accepts the patch and drops it.
const stampedGenerations = new Map<EnvironmentId, number>();

function readLocalStorageDismissed(): boolean {
  try {
    return getLocalStorageItem(DISMISSED_KEY, Schema.Boolean) === true;
  } catch {
    return false;
  }
}

function isDismissedAnywhere(): boolean {
  return isStarPromptDismissed({
    session: dismissedThisSession,
    localStorage: readLocalStorageDismissed(),
    clientSettings: getClientSettings().githubStarPromptDismissed,
    servers: appAtomRegistry.get(starPromptServersAtom),
  });
}

/** Copies a dismissal found in any store to local storage, client settings, and every connected server. */
function syncDismissal(): void {
  if (!isDismissedAnywhere()) return;
  dismissedThisSession = true;
  if (!readLocalStorageDismissed()) {
    try {
      setLocalStorageItem(DISMISSED_KEY, true, Schema.Boolean);
    } catch {}
  }
  // A write before hydration would start it, and a failed hydration notifies this listener again.
  if (
    isClientSettingsHydrated() &&
    !getClientSettings().githubStarPromptDismissed &&
    !clientSettingsWriteInFlight
  ) {
    clientSettingsWriteInFlight = true;
    void persistClientSettingsUpdate((current) => ({ ...current, githubStarPromptDismissed: true }))
      .catch(() => undefined)
      .finally(() => {
        clientSettingsWriteInFlight = false;
      });
  }
  for (const { environmentId, generation } of starPromptServersToStamp(
    appAtomRegistry.get(starPromptServersAtom),
    stampedGenerations,
  )) {
    stampedGenerations.set(environmentId, generation);
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { githubStarPromptDismissed: true } } },
      { label: "dismiss GitHub star prompt", reportFailure: false, reportDefect: false },
    );
  }
}

/** Keeps a dismissal from any tab, client, or server in sync with the others while the app runs. */
export function startGitHubStarPromptSync(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(starPromptServersAtom, syncDismissal),
    subscribeClientSettings(syncDismissal),
    subscribeClientSettingsHydration(syncDismissal),
    subscribeLocalStorageKey(DISMISSED_KEY, syncDismissal),
  ];
  syncDismissal();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

/**
 * Counts a sent prompt. Upstream GitHub star prompt counting and repository star queries are
 * disabled in Remote Workspace Edition.
 */
export async function recordPromptSent(_environmentId: EnvironmentId): Promise<void> {
  return;
}
