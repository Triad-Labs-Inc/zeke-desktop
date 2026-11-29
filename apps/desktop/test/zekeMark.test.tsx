// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { stubZeke } from "./fakeZeke.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ZekeMark", () => {
  it("tops the rail: the tile, the person and the agent, hidden from assistive technology", () => {
    stubZeke();
    render(<App />);

    const rail = screen.getByRole("complementary", { name: "Zeke" });
    const mark = rail.querySelector("svg");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    expect(mark?.querySelectorAll("rect")).toHaveLength(1);
    expect(mark?.querySelectorAll("circle")).toHaveLength(2);
  });
});
