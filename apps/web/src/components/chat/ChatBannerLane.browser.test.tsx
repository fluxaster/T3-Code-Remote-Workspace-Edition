import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { ChatBannerLane } from "./ChatBannerLane";

it("reserves the error lane above the first message when side chat opens and closes", async () => {
  const view = (width: number, threadError: string | null) => (
    <div className="flex h-96 flex-col" style={{ width }} data-testid="canvas">
      <style>{appCss}</style>
      <ChatBannerLane
        environmentId={EnvironmentId.make("test")}
        providerStatus={null}
        providerStatusDismissalKey={null}
        onOpenProviderSetup={() => {}}
        threadId={ThreadId.make("test")}
        threadError={threadError}
        threadErrorClass={null}
        threadErrorCode={null}
        threadErrorBannerKey={null}
        recovery={null}
        setThreadError={() => {}}
        setThreadErrorBannerDismissTick={() => {}}
      />
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="scroll">
        <a href="#message" data-testid="message">
          First message
        </a>
      </div>
    </div>
  );
  const error = "Connection closed. ".repeat(12);
  await using screen = await render(view(800, null));
  const bounds = (id: string) => screen.getByTestId(id).element().getBoundingClientRect();
  expect(bounds("scroll").top).toBe(bounds("canvas").top);
  for (const width of [800, 360, 216, 800]) {
    await screen.rerender(view(width, error));
    const lane = screen.container.querySelector<HTMLElement>(".chat-banner-lane")!;
    const box = lane.getBoundingClientRect();
    expect(box.height).toBeGreaterThan(0);
    expect(bounds("scroll").top).toBeGreaterThanOrEqual(box.bottom);
    expect(bounds("message").top).toBeGreaterThanOrEqual(box.bottom);
    expect(bounds("scroll").height).toBeGreaterThan(0);
  }
  await screen.rerender(view(800, null));
  expect(bounds("scroll").top).toBe(bounds("canvas").top);
});
