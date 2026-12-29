// oxlint-disable-next-line t3code/no-dom-test-environment -- Drive decoding errors and in-flight asset renewals without fetching signed URLs.
// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
// oxlint-disable-next-line t3code/require-disposable-render -- The browser renderer needs Playwright. renderAudio scopes act to this unit test.
import { act } from "react";
// oxlint-disable-next-line t3code/require-disposable-render -- This DOM fixture owns the root and disposes it with the asset service.
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { InlineAudioPreview } from "../components/files/InlineAudioPreview";
import {
  buildExpandedImagePreview,
  expandedImageKey,
} from "../components/chat/ExpandedImagePreview";

import * as assetUrls from "./assetUrls";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderAudio() {
  const mint = vi.fn<() => Promise<string | null>>();
  vi.spyOn(assetUrls, "useAssetUrlRefresh").mockReturnValue(mint);
  vi.spyOn(assetUrls, "useAssetUrlState").mockImplementation((environment, resource) =>
    resource?._tag === "workspace-file"
      ? {
          _tag: "Success",
          url: `/signed/${environment}/${resource.path}`,
          expiresAt: 1000,
          fileRevision: "unchanged",
        }
      : { _tag: "Loading" },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  // oxlint-disable-next-line t3code/require-disposable-render -- React's unit-test root is disposed alongside the mocked observer.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private readonly visible: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        this.visible([{ isIntersecting: true }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const open = vi.fn();
  const show = (environment = "one") =>
    act(async () =>
      root.render(
        <InlineAudioPreview
          name="clip.wav"
          environmentId={EnvironmentId.make(environment)}
          resource={{ _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "clip.wav" }}
          onOpen={open}
        />,
      ),
    );
  const fail = () =>
    act(() => {
      container.querySelector("audio")!.dispatchEvent(new Event("error"));
    });
  const retry = () =>
    act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label*="Retry"]')!.click(),
    );
  const url = () => container.querySelector("audio")?.getAttribute("src");
  return {
    mint,
    show,
    fail,
    retry,
    open,
    url,
    container,
    [Symbol.dispose]() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

it("re-signs an expired audio chip even when the file revision is unchanged and opening the file is available", async () => {
  using audio = renderAudio();
  await audio.show();
  expect(audio.url()).toBe("/signed/one/clip.wav?file-revision=unchanged");
  audio.fail();
  audio.mint.mockResolvedValueOnce("/signed/fresh?token=2");
  await audio.retry();
  expect(audio.open).not.toHaveBeenCalled();
  expect(audio.mint).toHaveBeenCalledTimes(1);
  expect(audio.url()).toBe("/signed/fresh?token=2&file-revision=unchanged");
});

it("ignores a late signature from the previous environment and shows renewal errors for retry", async () => {
  using audio = renderAudio();
  const late = Promise.withResolvers<string>();
  audio.mint.mockReturnValueOnce(late.promise).mockRejectedValueOnce(new Error("Signing offline"));
  await audio.show();
  audio.fail();
  await audio.retry();
  await audio.show("two");
  await act(async () => late.resolve("/signed/stale"));
  expect(audio.url()).toContain("/signed/two/");
  audio.fail();
  await audio.retry();
  expect(audio.container.querySelector('[role="alert"]')?.textContent).toBe("Signing offline");
  audio.mint.mockResolvedValueOnce("/signed/reconnected");
  await audio.retry();
  expect(audio.url()).toContain("/signed/reconnected");
});

it("keys saved gallery images by environment and resource, leaving draft blob URLs alone", () => {
  const preview = (previewUrl: string, id = "one") =>
    buildExpandedImagePreview(
      [
        {
          type: "image",
          id: "att",
          name: "proof.png",
          mimeType: "image/png",
          sizeBytes: 42,
          previewUrl,
        },
      ],
      "att",
      { environmentId: EnvironmentId.make(id) },
    )!;
  const saved = preview("/assets/old");
  expect(saved.images[0]?.actionsSource?.asset).toEqual({
    environmentId: "one",
    resource: { _tag: "attachment", attachmentId: "att" },
  });
  expect(expandedImageKey(saved)).toBe(expandedImageKey(preview("/assets/new")));
  expect(expandedImageKey(saved)).not.toBe(expandedImageKey(preview("/assets/new", "two")));
  expect(preview("blob:draft").images[0]?.actionsSource?.asset).toBeUndefined();
});
