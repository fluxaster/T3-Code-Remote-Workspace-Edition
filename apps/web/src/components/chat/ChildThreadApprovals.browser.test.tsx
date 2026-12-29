import type { ChildThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { makeThreadFixture } from "~/test-fixtures";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn() }));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { respondToApproval: {}, respondToUserInput: {} },
}));
vi.mock("../../state/environments", () => ({ useEnvironmentLabel: (id: string) => id }));
vi.mock("../../state/entities", () => ({
  useProject: () => ({ title: "Project", workspaceRoot: "/repo" }),
}));
vi.mock("../../lib/crossThreadCommunication", () => ({ resolveThreadEngineBadge: () => "Codex" }));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  const shell = makeThreadFixture({
    id: thread.threadId,
    environmentId: thread.environmentId,
    title: "Compile task",
  });
  const requests: ChildThreadRequests = {
    children: [shell],
    approvalCount: 1,
    questionCount: 0,
    questions: [],
    approvals: [
      {
        thread,
        shell,
        title: "Compile task",
        approval: {
          allowedDecisions: ["accept", "decline"],
          requestId: RuntimeRequestId.make("approval"),
          requestKind: "command",
          detail: "Run compiler",
          createdAt: "2026-11-01T00:00:00.000Z",
          responseCapability: "live",
        },
      },
    ],
  };
  return requests;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const requests = setup();
  const open = vi.fn();
  await using screen = await render(
    <ChildThreadApprovals requests={requests} onOpenThread={open} />,
  );
  await expect
    .element(screen.getByText("Codex · gpt-5.4 · child-env · Project · /repo"))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "More approval options" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Open source session" }).click();
  expect(open).toHaveBeenCalledWith("child", "child-env");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it.each([
  ["thread-abcd1234", "thread-efgh5678", "#abcd1234", "#efgh5678"],
  ["one-12345678", "two-12345678", "#one-12345678", "#two-12345678"],
])(
  "distinguishes identical approvals by thread, including the controls for %s and %s",
  async (left, right, first, second) => {
    const requests = setup();
    const original = requests.approvals[0]!;
    const { allowedDecisions: _choices, ...approval } = original.approval;
    const open = vi.fn();
    state.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    const approvals = [left, right].map((id) => {
      const threadId = ThreadId.make(id);
      return {
        ...original,
        thread: { ...original.thread, threadId },
        shell: { ...original.shell, id: threadId },
        approval: {
          ...approval,
          options: [
            { decision: "accept" as const, label: "Approve" },
            { decision: "decline" as const, label: "Decline" },
          ],
        },
      };
    });
    const cards = (entries: typeof approvals) => (
      <ChildThreadApprovals
        requests={{
          ...requests,
          approvalCount: 2,
          approvals: entries,
          children: entries.map((item) => item.shell),
        }}
        onOpenThread={open}
      />
    );
    await using screen = await render(cards(approvals));
    await expect
      .element(screen.getByRole("button", { name: /More approval options|Cancel/ }))
      .not.toBeInTheDocument();
    for (const suffix of [first, second]) {
      const title = `Compile task · child-env · ${suffix}`;
      const region = screen.getByRole("region", { name: `Approval from ${title}`, exact: true });
      await expect.element(region.getByText(`Approval needed from ${title}`)).toBeVisible();
      await expect.element(region.getByText("Run compiler")).toBeVisible();
      for (const label of ["Open source session", "Approve", "Decline"]) {
        await expect
          .element(
            screen.getByRole("button", {
              name: `${label} Approval from ${title}`,
              exact: true,
            }),
          )
          .toBeEnabled();
      }
    }
    await screen.rerender(cards(approvals.toReversed()));
    await screen
      .getByRole("button", { name: new RegExp(`^Open source session.*${second}$`) })
      .click();
    expect(open).toHaveBeenCalledWith(right, "child-env");
    await screen.getByRole("button", { name: new RegExp(`^Approve .*${first}$`) }).click();
    expect(state.respond).toHaveBeenCalledWith({
      environmentId: "child-env",
      input: { threadId: left, requestId: "approval", decision: "accept" },
    });
    const remaining = approvals[1]!;
    await screen.rerender(
      <ChildThreadApprovals
        requests={{ ...requests, approvals: [remaining], children: [remaining.shell] }}
        onOpenThread={open}
      />,
    );
    await expect
      .element(screen.getByRole("region", { name: "Approval from Compile task", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Approve", exact: true }))
      .toBeEnabled();
  },
);

it("submits the selected native question to its original environment and thread alongside a same-name approval", async () => {
  const requests = setup();
  state.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const shell = makeThreadFixture({
    id: ThreadId.make("child"),
    environmentId: EnvironmentId.make("peer"),
    title: "Compile task",
  });
  await using screen = await render(
    <ChildThreadApprovals
      onOpenThread={vi.fn()}
      requests={{
        ...requests,
        children: [...requests.children, shell],
        questionCount: 1,
        questions: [
          {
            thread: { threadId: shell.id, environmentId: shell.environmentId },
            shell,
            title: shell.title,
            userInput: {
              requestId: RuntimeRequestId.make("approval"),
              createdAt: shell.createdAt,
              responseCapability: "live",
              dismissible: false,
              questions: [
                {
                  id: "next",
                  header: "Action",
                  question: "What next?",
                  multiSelect: false,
                  allowCustomAnswer: false,
                  options: [{ label: "Continue", value: "  continue  ", description: "Resume" }],
                },
              ],
            },
          },
        ],
      }}
    />,
  );
  await screen.getByRole("button", { name: /^Compile task.*peer/ }).click();
  await expect
    .element(screen.getByRole("region", { name: /Question in Compile task.*peer.*#child/ }))
    .toHaveFocus();
  const submit = screen.getByRole("button", { name: /^Submit answer.*peer.*#child/ });
  await expect.element(submit).toBeDisabled();
  await screen.getByRole("button", { name: /^Continue.*peer.*#child/ }).click();
  await submit.click();
  expect(state.respond.mock.calls).toEqual([
    [
      {
        environmentId: "peer",
        input: { threadId: "child", requestId: "approval", answers: { next: "  continue  " } },
      },
    ],
  ]);
});
