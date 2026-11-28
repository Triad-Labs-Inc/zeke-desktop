import { describe, expect, it } from "vitest";
import {
  answered,
  handOver,
  shownText,
  startComposer,
  typeText,
} from "../src/renderer/lib/composerText.ts";

describe("the text box", () => {
  it("shows the text read-only while the call is out, then empties once it is queued", () => {
    const handed = handOver(typeText(startComposer(""), "Hello"), "Hello");
    expect(shownText(handed)).toBe("Hello");
    expect(answered(handed, true)).toEqual({ text: "", handedOver: null });
  });

  it("keeps the text when the main process did not answer, or did not queue it", () => {
    const handed = handOver(typeText(startComposer(""), "Hello"), "Hello");
    expect(answered(handed, false)).toEqual({ text: "Hello", handedOver: null });
  });

  it("opens with the channel's draft", () => {
    expect(shownText(startComposer("Half a thought"))).toBe("Half a thought");
  });
});
