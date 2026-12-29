import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AttachmentToolkit } from "../attachment/tools.ts";
import { ThreadToolkit } from "../thread/tools.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("keeps discovery neutral and points to the result cursor and task list", () => {
  const descriptions = [
    OrchestratorToolkit.tools,
    ThreadToolkit.tools,
    AttachmentToolkit.tools,
  ].flatMap((tools) => Object.values(tools).map((tool) => tool.description));
  for (const description of descriptions) {
    expect(description).not.toMatch(
      /\b(?:never|do not|don't|forbidden|cannot|must not|poll|call again|nested subagents?)\b/i,
    );
  }
  expect(OrchestratorToolkit.tools.task_status.description).toContain("nextCursor");
  expect(OrchestratorToolkit.tools.task_status.description).toContain("list");
});
