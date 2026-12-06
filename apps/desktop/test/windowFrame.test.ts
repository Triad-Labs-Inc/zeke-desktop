import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  titleBarStripHeight,
  trafficLightPosition,
  trafficLightsInset,
  windowFrameFor,
} from "../src/main/windowFrame.ts";
import { titleBarArgument, titleBarFromArguments } from "../src/titleBar.ts";

describe("windowFrameFor", () => {
  it("hides macOS's title bar, places the traffic lights and tells the page", () => {
    const frame = windowFrameFor("darwin");
    expect(frame.windowOptions).toEqual({ titleBarStyle: "hidden", trafficLightPosition });
    expect(frame.webPreferences).toEqual({ additionalArguments: ["--zeke-title-bar=inset"] });
  });

  it("centres the traffic lights in the 40-pixel title bar", () => {
    expect(titleBarStripHeight).toBe(40);
    // 14-pixel lights on macOS 26: (40 - 14) / 2 from the top.
    expect(trafficLightPosition).toEqual({ x: 16, y: 13 });
  });

  it("matches the page's --title-bar-height and --traffic-lights-inset", () => {
    const css = readFileSync(new URL("../src/renderer/styles.css", import.meta.url), "utf8");
    expect(css).toContain(`--title-bar-height: ${titleBarStripHeight}px;`);
    expect(trafficLightsInset).toBe(86);
    expect(css).toContain(`--traffic-lights-inset: ${trafficLightsInset}px;`);
  });

  it.each(["linux", "win32"] as const)("adds nothing on %s", (platform) => {
    expect(windowFrameFor(platform)).toEqual({ windowOptions: {}, webPreferences: {} });
  });
});

describe("the title bar argument", () => {
  it("reads back what the main process adds, among other arguments", () => {
    const argv = ["/path/to/Electron", "--type=renderer", titleBarArgument("inset")];
    expect(titleBarFromArguments(argv)).toBe("inset");
    expect(titleBarFromArguments([titleBarArgument("native")])).toBe("native");
  });

  it("reads anything missing or unknown as native", () => {
    expect(titleBarFromArguments([])).toBe("native");
    expect(titleBarFromArguments(["--zeke-title-bar=hidden"])).toBe("native");
    expect(titleBarFromArguments(["--zeke-title-bar"])).toBe("native");
    expect(titleBarFromArguments(["--zeke-title-bar=inset-ish"])).toBe("native");
  });
});
