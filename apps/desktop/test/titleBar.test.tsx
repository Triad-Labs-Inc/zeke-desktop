// @vitest-environment jsdom
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ZekeApi } from "../src/ipc.ts";
import { followTitleBar } from "../src/renderer/lib/titleBar.ts";
import { stubZeke } from "./fakeZeke.tsx";

const html = document.documentElement;

afterEach(() => {
  vi.unstubAllGlobals();
  html.removeAttribute("data-title-bar");
  html.removeAttribute("data-full-screen");
});

describe("followTitleBar", () => {
  it("sets nothing and asks nothing with a native title bar", async () => {
    const isFullScreen = vi.fn<ZekeApi["isFullScreen"]>(() => Promise.resolve(true));
    const zeke = stubZeke({ titleBar: "native", isFullScreen });

    const stop = followTitleBar();
    zeke.pushFullScreen(true);
    await Promise.resolve();

    expect(html.hasAttribute("data-title-bar")).toBe(false);
    expect(html.hasAttribute("data-full-screen")).toBe(false);
    expect(isFullScreen).not.toHaveBeenCalled();
    stop();
  });

  it("marks an inset title bar at once, before any answer", () => {
    stubZeke({ titleBar: "inset", isFullScreen: () => new Promise(() => {}) });

    const stop = followTitleBar();

    expect(html.dataset["titleBar"]).toBe("inset");
    expect(html.hasAttribute("data-full-screen")).toBe(false);
    stop();
  });

  it("marks full screen from the answer, then follows the changes until stopped", async () => {
    const zeke = stubZeke({ titleBar: "inset", isFullScreen: () => Promise.resolve(true) });

    const stop = followTitleBar();
    await waitFor(() => expect(html.hasAttribute("data-full-screen")).toBe(true));

    zeke.pushFullScreen(false);
    expect(html.hasAttribute("data-full-screen")).toBe(false);
    zeke.pushFullScreen(true);
    expect(html.hasAttribute("data-full-screen")).toBe(true);

    stop();
    zeke.pushFullScreen(false);
    expect(html.hasAttribute("data-full-screen")).toBe(true);
  });

  it("keeps a change told before the answer, which is older", async () => {
    const answer = Promise.withResolvers<boolean>();
    const zeke = stubZeke({ titleBar: "inset", isFullScreen: () => answer.promise });

    const stop = followTitleBar();
    zeke.pushFullScreen(true);
    answer.resolve(false);
    await answer.promise;
    await Promise.resolve();

    expect(html.hasAttribute("data-full-screen")).toBe(true);
    stop();
  });

  it("ignores an answer that arrives after it stopped", async () => {
    const answer = Promise.withResolvers<boolean>();
    stubZeke({ titleBar: "inset", isFullScreen: () => answer.promise });

    const stop = followTitleBar();
    stop();
    answer.resolve(true);
    await answer.promise;
    await Promise.resolve();

    expect(html.hasAttribute("data-full-screen")).toBe(false);
  });
});
