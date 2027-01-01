// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectionDirectory } from "../src/connectionDirectory.ts";
import { ConnectionMark } from "../src/renderer/components/connections/connection-mark.tsx";

const files = import.meta.glob<string>("../src/renderer/assets/app-marks/*.svg", {
  eager: true,
  query: "?raw",
  import: "default",
});

describe("The logos of the apps Zeke lists", () => {
  it("shows each app's own, and the plug for any other", () => {
    for (const { appId } of connectionDirectory) {
      const { container } = render(<ConnectionMark appId={appId} />);
      expect([appId, container.querySelectorAll("img").length > 0]).toEqual([appId, true]);
    }
    for (const appId of [null, "unheard-of"]) {
      const { container } = render(<ConnectionMark appId={appId} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("svg")).not.toBeNull();
    }
  });

  it("holds nothing but drawings in their files", () => {
    expect(Object.keys(files).length).toBeGreaterThanOrEqual(connectionDirectory.length);
    for (const svg of Object.values(files)) {
      expect(svg).toContain("<svg");
      expect(svg.replaceAll(/xmlns(:xlink)?="[^"]*"/g, "")).not.toMatch(
        /<script|<image|<foreignObject|\son\w+=|https?:|@import/i,
      );
    }
  });
});
