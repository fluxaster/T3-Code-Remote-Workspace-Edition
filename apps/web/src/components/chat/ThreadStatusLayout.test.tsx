import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";

import { ChatBannerLane } from "./ChatBannerLane";
import { RemoteLimitStatusRow } from "./RemoteLimitStatusRow";

it("keeps one row through unavailable, refreshing and unavailable, reserving cards only before the first reading", () => {
  const failed: ServerProviderUsageLimits = {
    checkedAt: "2026-09-01T12:00:00.000Z",
    windows: [],
    unavailable: { reason: "probeFailed" },
  };
  const render = (
    limits: ServerProviderUsageLimits | undefined,
    refreshing: boolean,
    expanded = true,
  ) =>
    renderToStaticMarkup(
      <RemoteLimitStatusRow
        expanded={expanded}
        driver={ProviderDriverKind.make("claudeAgent")}
        limits={limits}
        label="Claude"
        status={refreshing ? "Refreshing…" : "Unavailable"}
        refreshing={refreshing}
      />,
    );
  const idle = render(failed, false);
  const busy = render(failed, true);
  const settled = render({ ...failed, checkedAt: "2026-09-01T12:00:16.000Z" }, false);
  const outer = (markup: string) => markup.slice(0, markup.indexOf(">"));
  expect(outer(idle)).toContain("min-h-8");
  expect(outer(busy)).toBe(outer(idle));
  expect(outer(settled)).toBe(outer(idle));
  expect(busy).toContain("sr-only");
  expect(busy).toContain("Refreshing…");
  expect(settled).toContain("Unavailable");
  expect(outer(render(undefined, true))).toContain("min-h-[4.5rem]");
  expect(outer(render(undefined, true, false))).toBe(outer(idle));
});

it("keeps a visible error in the flex flow before the timeline and an empty lane heightless", () => {
  const lane = (error: string | null) => (
    <ChatBannerLane
      environmentId={EnvironmentId.make("layout")}
      providerStatus={null}
      providerStatusDismissalKey={null}
      onOpenProviderSetup={() => {}}
      threadId={ThreadId.make("layout")}
      threadError={error}
      threadErrorClass={null}
      threadErrorCode={null}
      threadErrorBannerKey={null}
      recovery={null}
      setThreadError={() => {}}
      setThreadErrorBannerDismissTick={() => {}}
    />
  );
  expect(renderToStaticMarkup(lane(null))).toBe("");
  const html = renderToStaticMarkup(lane("Connection closed"));
  const wrapper = html.slice(0, html.indexOf(">"));
  expect(wrapper).toContain("chat-banner-lane");
  expect(wrapper).toContain("shrink-0");
  expect(wrapper).toContain("pb-3");
  expect(wrapper).toContain("overflow-y-auto");
  expect(wrapper).not.toMatch(/absolute|fixed|sticky|top-0|z-30/);
  expect(html).toContain("Connection closed");
  expect(html).toContain("Dismiss error");
});
