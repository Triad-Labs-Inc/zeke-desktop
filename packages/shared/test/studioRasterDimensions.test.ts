import { describe, expect, it } from "vitest";
import { probeDataUrlDimensions } from "../src/studioRasterDimensions.ts";

describe("picture size from a data URL", () => {
  it("reads a PNG's size and refuses what is not a picture", () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    );
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(probeDataUrlDimensions(`data:image/png;base64,${png.toString("base64")}`)).toEqual({
      width: 640,
      height: 480,
    });
    expect(probeDataUrlDimensions("data:text/plain;base64,aGVsbG8=")).toBeNull();
    expect(probeDataUrlDimensions("data:image/png;base64,***")).toBeNull();
  });
});
