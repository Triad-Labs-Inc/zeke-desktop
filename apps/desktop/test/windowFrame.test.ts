import { describe, expect, it } from "vitest";
import {
  titleBarStripHeight,
  trafficLightPosition,
  windowFrameFor,
} from "../src/main/windowFrame.ts";
import { titleBarArgument, titleBarFromArguments } from "../src/titleBar.ts";

describe("windowFrameFor", () => {
  it("hides macOS's title bar, places the traffic lights and tells the page", () => {
    const frame = windowFrameFor("darwin");
    expect(frame.windowOptions).toEqual({ titleBarStyle: "hidden", trafficLightPosition });
    expect(frame.webPreferences).toEqual({ additionalArguments: ["--zeke-title-bar=inset"] });
  });

  it("places the traffic lights in a strip of 28 pixels", () => {
    expect(titleBarStripHeight).toBe(28);
    expect(trafficLightPosition).toEqual({ x: 14, y: 7 });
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
