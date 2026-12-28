import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";

/** The English title the server gives a new scratch project; shown translated. */
export const SCRATCH_PROJECT_TITLE = "No project";

/**
 * A scratch project still named by the server shows "No project" in the viewer's language.
 * Null for other projects and for a scratch project the user renamed, which keeps its name.
 */
export function scratchProjectDefaultLabel(
  project: Pick<EnvironmentProject, "isScratch" | "hasCustomTitle" | "title">,
  resolve: M,
): string | null {
  // The project list can arrive before the environment publishes its scratch root.
  const serverTitle = project.title === SCRATCH_PROJECT_TITLE;
  if (project.isScratch !== true && !serverTitle) return null;
  if (project.hasCustomTitle === true && !(project.isScratch && serverTitle)) return null;
  return resolve(msg("No project"));
}
