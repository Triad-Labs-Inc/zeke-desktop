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
  it("tops the rail, hidden from assistive technology, in both themes' colours", () => {
    stubZeke();
    render(<App />);

    const rail = screen.getByRole("complementary", { name: "Zeke" });
    const mark = rail.querySelector("svg");
    expect(mark?.getAttribute("aria-hidden")).toBe("true");
    // The tile is ink on a light window and paper on a dark one; the person
    // the other way round.
    const tile = mark?.querySelector("rect")?.getAttribute("class") ?? "";
    expect(tile.split(" ")).toEqual(["fill-[#37352F]", "dark:fill-[#F7F6F3]"]);
    const person = mark?.querySelector("circle")?.getAttribute("class") ?? "";
    expect(person.split(" ")).toEqual(["fill-[#F7F6F3]", "dark:fill-[#37352F]"]);
  });
});
