import { describe, expect, it } from "vitest";
import { filesOfPaste } from "../src/renderer/lib/pastedFiles.ts";

/** What a paste in a message box adds, by the clipboard's shape (`lib/pastedFiles.ts`). */

const now = new Date(2026, 10, 30, 14, 5);
const picture = () => new File(["png"], "image.png", { type: "image/png" });
const onDisk = new Set<File>();
const fromFinder = (name: string) => {
  const file = new File(["bytes"], name, { type: "" });
  onDisk.add(file);
  return file;
};
const hasPath = (file: File) => onDisk.has(file);

describe("a paste", () => {
  it("of text alone is the text area's", () => {
    expect(filesOfPaste(["text/plain"], [], hasPath, now)).toBeNull();
  });

  it("of text with a picture of it (cells from Numbers or Excel, text from Keynote) is the text alone", () => {
    expect(
      filesOfPaste(["text/plain", "text/html", "Files"], [picture()], hasPath, now),
    ).toBeNull();
  });

  it("of a picture copied in a browser (the picture and an HTML tag, no plain text) adds the picture", () => {
    const added = filesOfPaste(["text/html", "Files"], [picture()], hasPath, now);
    expect(added).toHaveLength(1);
    expect(added![0]!.type).toBe(picture().type);
  });

  it("of files copied in the Finder adds them as they are, though their names come as text too", () => {
    const report = fromFinder("report.pdf");
    const image = fromFinder("image.png");
    const added = filesOfPaste(["Files", "text/plain"], [report, image], hasPath, now);
    // The very `File`s: never wrapped again, so the preload still reads their paths.
    expect(added?.[0]).toBe(report);
    expect(added?.[1]).toBe(image);
  });

  it("of a picture with no text (a screenshot) adds it, named for when it was pasted", () => {
    const added = filesOfPaste(["Files"], [picture()], hasPath, now);
    expect(added?.map((file) => file.name)).toEqual(["Pasted image 2026-11-30 at 14.05.png"]);
    expect(added?.[0]?.type).toBe("image/png");
  });

  it("keeps a pathless file's own useful name", () => {
    const named = new File(["x"], "diagram.png", { type: "image/png" });
    expect(filesOfPaste(["Files"], [named], hasPath, now)?.[0]).toBe(named);
  });
});
