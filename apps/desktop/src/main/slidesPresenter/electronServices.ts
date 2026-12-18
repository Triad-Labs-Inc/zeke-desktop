import {
  app,
  BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  screen,
} from "electron";
import { Context, Effect, Layer } from "effect";
import path from "node:path";
import { AudienceWindowChannel } from "../../audienceWindowIpc.ts";
import { PresenterWindowChannel } from "../../presenterWindowIpc.ts";
import {
  SlidesPresenterChannel,
  type SlidesPresenterStartAnswer,
} from "../../slidesPresenterIpc.ts";
import { isAppSender } from "../appPage.ts";
import { ipcSenderOf, sendToAppWindows } from "../appWindows.ts";
import { decodeSlidesPresenterStart } from "./presenterRequests.ts";
import {
  type PresentationDisplay,
  type PresentationRole,
  PresentationWindowFailed,
  PresentationWindows,
  PresenterDisplays,
  PresenterListener,
  PresenterViewNotOffered,
  SlidesPresenter,
} from "./SlidesPresenter.ts";

/**
 * The Electron side of presenter view: the displays, the two windows and
 * every IPC call about them. Started once, in the app's scope, which
 * removes each listener and handler it added when it closes.
 */

const onMac = process.platform === "darwin";

const electronDisplays = Layer.succeed(
  PresenterDisplays,
  PresenterDisplays.of({
    all: Effect.sync(() => {
      const primaryId = screen.getPrimaryDisplay().id;
      return screen
        .getAllDisplays()
        .map((display): PresentationDisplay => ({ id: display.id, bounds: display.bounds }))
        .toSorted((a, b) => Number(b.id === primaryId) - Number(a.id === primaryId));
    }),
  }),
);

/** Covers the window's display, menu bar and Dock included, at once and without an animation. */
const fillDisplay = (window: BrowserWindow) => {
  if (onMac) {
    window.setSimpleFullScreen(true);
  } else {
    window.setFullScreen(true);
  }
};

const leaveFullScreen = (window: BrowserWindow) => {
  if (onMac) {
    window.setSimpleFullScreen(false);
  } else {
    window.setFullScreen(false);
  }
};

/**
 * The windows load `present.html`, a page of its own: never the app's page,
 * so no app or Studio call is answered for them and nothing sent to the
 * app's windows reaches them. Each has only its own preload.
 */
const electronPresentationWindows = (presentPageUrl: string) =>
  Layer.succeed(
    PresentationWindows,
    PresentationWindows.of({
      open: (role: PresentationRole, display, closed) =>
        Effect.try({
          try: () => {
            const window = new BrowserWindow({
              ...display.bounds,
              show: false,
              frame: false,
              title: role === "presenter" ? "Presenter view" : "Slides",
              backgroundColor: role === "presenter" ? "#191816" : "#000000",
              webPreferences: {
                preload: path.join(
                  import.meta.dirname,
                  role === "presenter"
                    ? "../preload/slidesPresenter.cjs"
                    : "../preload/slidesAudience.cjs",
                ),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            });
            const contents = window.webContents;
            const id = contents.id;
            contents.setWindowOpenHandler(() => ({ action: "deny" }));
            contents.on("will-navigate", (event) => event.preventDefault());
            // A page that cannot load or that crashes ends the presentation.
            contents.once("did-fail-load", () => window.close());
            contents.once("render-process-gone", () => window.close());
            window.once("closed", () => {
              Effect.runFork(closed(id));
            });
            window.once("ready-to-show", () => {
              fillDisplay(window);
              // The audience window never takes the keys from the presenter's.
              if (role === "presenter") {
                window.show();
              } else {
                window.showInactive();
              }
            });
            void window.loadURL(presentPageUrl);
            return {
              id,
              moveTo: (to: PresentationDisplay) =>
                Effect.sync(() => {
                  if (!window.isDestroyed()) {
                    leaveFullScreen(window);
                    window.setBounds(to.bounds);
                    fillDisplay(window);
                  }
                }),
              send: (channel: string, payload: unknown) =>
                Effect.sync(() => {
                  if (!window.isDestroyed()) {
                    contents.send(channel, payload);
                  }
                }),
              close: Effect.sync(() => {
                if (!window.isDestroyed()) {
                  window.close();
                }
              }),
            };
          },
          catch: () =>
            new PresentationWindowFailed({ message: "The presentation window could not open." }),
        }),
    }),
  );

const electronListener = (appPageUrl: string) =>
  Layer.succeed(
    PresenterListener,
    PresenterListener.of({
      offeredChanged: (offered) =>
        sendToAppWindows(appPageUrl, SlidesPresenterChannel.presenterViewOfferedChanged, offered),
      ended: (ended) =>
        sendToAppWindows(appPageUrl, SlidesPresenterChannel.presenterViewEnded, ended),
    }),
  );

/** The id of the page that sent a call from its main frame, or `null` from a subframe. */
const mainFrameSenderId = (event: IpcMainEvent | IpcMainInvokeEvent): number | null => {
  const frame = event.senderFrame;
  const mainFrame = event.sender.mainFrame;
  return frame !== null &&
    frame.processId === mainFrame.processId &&
    frame.routingId === mainFrame.routingId
    ? event.sender.id
    : null;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const notStarted = (message: string): SlidesPresenterStartAnswer => ({ ok: false, message });

// Electron's events and IPC calls arrive outside any Effect.
const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect);
const fork = (effect: Effect.Effect<void>) => {
  Effect.runFork(effect);
};

/**
 * Builds the presenter and answers its calls until `appScope` closes.
 * `presentPageUrl` is `present.html` beside the app's page.
 */
export const startSlidesPresenter = (appPageUrl: string, presentPageUrl: string) =>
  Effect.gen(function* () {
    const presenter = Context.get(
      yield* Layer.build(
        SlidesPresenter.layer.pipe(
          Layer.provide([
            electronDisplays,
            electronPresentationWindows(presentPageUrl),
            electronListener(appPageUrl),
          ]),
        ),
      ),
      SlidesPresenter,
    );
    const fromApp = (event: IpcMainInvokeEvent) => isAppSender(ipcSenderOf(event), appPageUrl);

    const handles: Record<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>> =
      {
        [SlidesPresenterChannel.presenterViewOffered]: async (event) =>
          fromApp(event) ? run(presenter.offered) : false,
        [SlidesPresenterChannel.startPresenterView]: async (event, input) => {
          if (!fromApp(event)) {
            return notStarted("Presenter view is started only from the app's window.");
          }
          const show = decodeSlidesPresenterStart(input);
          if (show === null) {
            return notStarted("This deck could not be presented.");
          }
          const opener = BrowserWindow.fromWebContents(event.sender);
          const openerDisplayId =
            opener === null ? null : screen.getDisplayMatching(opener.getBounds()).id;
          return run(
            presenter.start(show, openerDisplayId).pipe(
              Effect.as<SlidesPresenterStartAnswer>({ ok: true }),
              Effect.catch((error) =>
                Effect.succeed(
                  notStarted(
                    error instanceof PresenterViewNotOffered
                      ? "Presenter view needs a second display."
                      : error.message,
                  ),
                ),
              ),
            ),
          );
        },
        [SlidesPresenterChannel.endPresenterView]: async (event) => {
          if (fromApp(event)) {
            await run(presenter.end);
          }
        },
        [PresenterWindowChannel.load]: async (event) => {
          const id = mainFrameSenderId(event);
          return id === null
            ? null
            : run(presenter.loadPresenter(id).pipe(Effect.orElseSucceed(() => null)));
        },
        [AudienceWindowChannel.load]: async (event) => {
          const id = mainFrameSenderId(event);
          return id === null
            ? null
            : run(presenter.loadAudience(id).pipe(Effect.orElseSucceed(() => null)));
        },
      };

    const step = (windowId: number, input: unknown) =>
      isRecord(input) && (input["delta"] === 1 || input["delta"] === -1)
        ? presenter.step(windowId, input["delta"])
        : Effect.void;
    // Sent by the presentation windows, which never wait for an answer. Each
    // call is still checked against the window it came from.
    const sends: Record<string, (windowId: number, input: unknown) => Effect.Effect<void>> = {
      [PresenterWindowChannel.step]: step,
      [PresenterWindowChannel.goTo]: (windowId, input) =>
        isRecord(input) && typeof input["index"] === "number" && Number.isInteger(input["index"])
          ? presenter.goTo(windowId, input["index"])
          : Effect.void,
      [PresenterWindowChannel.swapScreens]: (windowId) => presenter.swapScreens(windowId),
      [PresenterWindowChannel.end]: (windowId) => presenter.endFrom(windowId),
      [AudienceWindowChannel.step]: step,
      [AudienceWindowChannel.end]: (windowId) => presenter.endFrom(windowId),
    };

    const onDisplaysChanged = () => fork(presenter.displaysChanged);
    const onQuit = () => fork(presenter.end);

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        for (const [channel, handle] of Object.entries(handles)) {
          ipcMain.handle(channel, handle);
        }
        for (const [channel, take] of Object.entries(sends)) {
          ipcMain.on(channel, (event, input: unknown) => {
            const id = mainFrameSenderId(event);
            if (id !== null) {
              fork(take(id, input));
            }
          });
        }
        screen.on("display-added", onDisplaysChanged);
        screen.on("display-removed", onDisplaysChanged);
        app.on("before-quit", onQuit);
      }),
      () =>
        Effect.sync(() => {
          for (const channel of Object.keys(handles)) {
            ipcMain.removeHandler(channel);
          }
          for (const channel of Object.keys(sends)) {
            ipcMain.removeAllListeners(channel);
          }
          screen.off("display-added", onDisplaysChanged);
          screen.off("display-removed", onDisplaysChanged);
          app.off("before-quit", onQuit);
        }).pipe(Effect.andThen(presenter.end)),
    );
  });
