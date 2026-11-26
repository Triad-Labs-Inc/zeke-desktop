// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Button } from "../src/renderer/components/ui/button.tsx";
import { cn } from "../src/renderer/lib/utils.ts";

afterEach(cleanup);

describe("cn", () => {
  it("lets a later Tailwind class override a conflicting earlier one", () => {
    expect(cn("px-3 py-1.5 text-sm", "px-2", undefined)).toBe("py-1.5 text-sm px-2");
  });
});

describe("Button", () => {
  it("renders the default variant and size with its data attributes", () => {
    render(<Button>Save</Button>);
    const button = screen.getByRole("button", { name: "Save" });

    expect(button.getAttribute("data-slot")).toBe("button");
    expect(button.getAttribute("data-variant")).toBe("default");
    expect(button.getAttribute("data-size")).toBe("default");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.classList).toContain("bg-primary");
  });

  it("applies the chosen variant and size and keeps the caller's class", () => {
    render(
      <Button variant="outline" size="icon" className="relative" aria-label="Close">
        x
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Close" });

    expect(button.getAttribute("data-variant")).toBe("outline");
    expect(button.getAttribute("data-size")).toBe("icon");
    expect(button.classList).toContain("border-input");
    expect(button.classList).toContain("size-8");
    expect(button.classList).toContain("relative");
    expect(button.classList).not.toContain("bg-primary");
  });
});
