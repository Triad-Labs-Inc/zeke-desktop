import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { IpcChannel } from "../src/ipc.ts";
import { BrowserNotOpened, SystemBrowser } from "../src/main/accounts/Accounts.ts";
import {
  buildSupportMailtoUrl,
  makeSupportIpcHandlers,
  supportBuildLabel,
  supportEmail,
} from "../src/main/support/supportIpc.ts";

const makeHandlers = (options: {
  readonly opened: Array<string>;
  readonly fail?: boolean;
  readonly buildLabel?: string;
}) =>
  Effect.runSync(
    makeSupportIpcHandlers(options.buildLabel ?? "Zeke 0.2.0 for Mac (Apple silicon)").pipe(
      Effect.provide(
        Layer.succeed(
          SystemBrowser,
          SystemBrowser.of({
            open: (url) => {
              options.opened.push(url);
              return options.fail === true ? Effect.fail(new BrowserNotOpened()) : Effect.void;
            },
          }),
        ),
      ),
    ),
  );

describe("supportIpc", () => {
  it("formats macOS and non-macOS build labels to match buildNameOf", () => {
    expect(supportBuildLabel("0.2.0", "darwin", "arm64")).toBe(
      "Zeke 0.2.0 for Mac (Apple silicon)",
    );
    expect(supportBuildLabel("0.2.0", "darwin", "x64")).toBe("Zeke 0.2.0 for Mac (Intel)");
    expect(supportBuildLabel("0.2.0", "linux", "x64")).toBe("Zeke 0.2.0 for Linux");
    expect(supportBuildLabel("0.2.0", "freebsd", "x64")).toBe("Zeke 0.2.0");
  });

  it("opens the support mailto URL with the main-owned address and build info", async () => {
    const opened: Array<string> = [];
    const handlers = makeHandlers({ opened });

    const ok = await Effect.runPromise(
      handlers[IpcChannel.contactSupport]({ topicTitle: "Channels and DMs" }),
    );

    expect(ok).toBe(true);
    expect(opened).toEqual([
      buildSupportMailtoUrl({
        topicTitle: "Channels and DMs",
        buildLabel: "Zeke 0.2.0 for Mac (Apple silicon)",
      }),
    ]);
    expect(opened[0]).toMatch(new RegExp(`^mailto:${supportEmail}\\?subject=`));
    expect(decodeURIComponent(opened[0] ?? "")).toContain(
      "subject=Zeke Desktop Help: Channels and DMs",
    );
    expect(decodeURIComponent(opened[0] ?? "")).toContain(
      "App: Zeke 0.2.0 for Mac (Apple silicon)",
    );
  });

  it("uses the generic subject when topicTitle is omitted or blank", async () => {
    const opened: Array<string> = [];
    const handlers = makeHandlers({ opened });

    expect(await Effect.runPromise(handlers[IpcChannel.contactSupport]({}))).toBe(true);
    expect(
      await Effect.runPromise(handlers[IpcChannel.contactSupport]({ topicTitle: "   " })),
    ).toBe(true);

    expect(opened).toHaveLength(2);
    expect(decodeURIComponent(opened[0] ?? "")).toContain("subject=Zeke Desktop Help&");
    expect(decodeURIComponent(opened[1] ?? "")).toContain("subject=Zeke Desktop Help&");
  });

  it("rejects non-object, overlong, and control-character inputs without opening mail", async () => {
    const opened: Array<string> = [];
    const handlers = makeHandlers({ opened });

    expect(await Effect.runPromise(handlers[IpcChannel.contactSupport](null))).toBe(false);
    expect(await Effect.runPromise(handlers[IpcChannel.contactSupport]("Channels"))).toBe(false);
    expect(
      await Effect.runPromise(handlers[IpcChannel.contactSupport]({ topicTitle: "a".repeat(121) })),
    ).toBe(false);
    expect(
      await Effect.runPromise(
        handlers[IpcChannel.contactSupport]({ topicTitle: "Channels\r\nbcc=evil@example.com" }),
      ),
    ).toBe(false);
    expect(opened).toEqual([]);
  });

  it("returns false cleanly when the system mail app cannot be opened", async () => {
    const opened: Array<string> = [];
    const handlers = makeHandlers({ opened, fail: true });

    const ok = await Effect.runPromise(handlers[IpcChannel.contactSupport]({}));

    expect(ok).toBe(false);
    expect(opened).toHaveLength(1);
  });
});
