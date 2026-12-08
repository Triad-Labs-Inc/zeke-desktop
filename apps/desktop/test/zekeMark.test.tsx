// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { stubZeke } from "./fakeZeke.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ZekeMark", () => {
  it("tops the rail with no workspace on screen: the tile, the person and the agent, hidden from assistive technology", async () => {
    const zeke = stubZeke();
    render(<App />);
    await screen.findByRole("button", { name: "Continue with Google" });
    act(() => zeke.pushOpenSettings("general"));

    const rail = await screen.findByRole("complementary", { name: "Zeke" });
    const mark = rail.querySelector("svg");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    expect(mark?.querySelectorAll("rect")).toHaveLength(1);
    expect(mark?.querySelectorAll("circle")).toHaveLength(2);
  });

  it("tops the sign-in card too, hidden from assistive technology", async () => {
    stubZeke();
    render(<App />);

    const card = (await screen.findByRole("heading", { name: "Sign in to Zeke" })).closest(
      "section",
    );
    const mark = card?.querySelector("svg");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    expect(mark?.querySelectorAll("rect")).toHaveLength(1);
  });
});
