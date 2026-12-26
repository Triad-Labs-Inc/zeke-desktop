import { assert, describe, it } from "@effect/vitest";
import { pathToFileURL } from "node:url";
import { isAppSender } from "../src/main/appPage.ts";

const sender = (frameUrl: string) => ({ isAppWindowMainFrame: true, frameUrl });

describe("isAppSender", () => {
  const packaged = "file:///Applications/Zeke.app/Contents/Resources/app/out/renderer/index.html";
  const devServer = "http://localhost:5173/";

  it("accepts the main frame of the app's window showing the app's page", () => {
    assert.isTrue(isAppSender({ isAppWindowMainFrame: true, frameUrl: packaged }, packaged));
    assert.isTrue(
      isAppSender({ isAppWindowMainFrame: true, frameUrl: `${packaged}#accounts` }, packaged),
    );
    assert.isTrue(
      isAppSender({ isAppWindowMainFrame: true, frameUrl: "http://localhost:5173/x" }, devServer),
    );
  });

  it("compares a packaged page as a file path, as Windows and Chromium write it", () => {
    // Node's pathToFileURL writes the drive letter as it was given;
    // Chromium may write it in lower case.
    const windowsApp = "file:///C:/Program%20Files/Zeke/resources/app/out/renderer/index.html";
    assert.isTrue(
      isAppSender(
        sender("file:///c:/Program%20Files/Zeke/resources/app/out/renderer/index.html"),
        windowsApp,
        "win32",
      ),
    );
    assert.isFalse(isAppSender(sender("file:///C:/Other/index.html"), windowsApp, "win32"));
    // A space, written escaped by one side and from a plain path by the other.
    const macApp = pathToFileURL("/Users/a b/Zeke.app/Contents/out/renderer/index.html").href;
    assert.isTrue(
      isAppSender(
        sender("file:///Users/a%20b/Zeke.app/Contents/out/renderer/index.html"),
        macApp,
        "darwin",
      ),
    );
  });

  it("refuses a subframe, a gone frame, or any other page", () => {
    assert.isFalse(isAppSender({ isAppWindowMainFrame: false, frameUrl: packaged }, packaged));
    assert.isFalse(isAppSender({ isAppWindowMainFrame: true, frameUrl: undefined }, packaged));
    for (const frameUrl of [
      "file:///tmp/other.html",
      "https://example.com/",
      "http://localhost:5174/",
      "http://localhost:5173/present.html",
      "http://localhost:5173/board-preview.html",
      "not a url",
    ]) {
      assert.isFalse(isAppSender({ isAppWindowMainFrame: true, frameUrl }, packaged), frameUrl);
      assert.isFalse(isAppSender({ isAppWindowMainFrame: true, frameUrl }, devServer), frameUrl);
    }
  });
});
