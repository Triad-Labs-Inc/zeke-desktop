import { type DesktopBuild, desktopLinkScheme } from "@zeke/shared";
import { app, BrowserWindow, ipcMain, Menu, utilityProcess } from "electron";
import { Effect, Layer } from "effect";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  accountsChannels,
  channelsChannels,
  IpcChannel,
  joinChannels,
  liveChannels,
  membersChannels,
  messagesChannels,
  workspacesChannels,
} from "../ipc.ts";
import { Accounts, defaultPendingSignInLifetime } from "./accounts/Accounts.ts";
import { type AccountsIpcHandlers, makeAccountsIpcHandlers } from "./accounts/accountsIpc.ts";
import { AccountStore } from "./accounts/AccountStore.ts";
import {
  electronAccountFile,
  electronAccountsListener,
  electronSystemBrowser,
  electronTokenCipher,
} from "./accounts/electronServices.ts";
import { type ServerChoice, serverAddressFor } from "./accounts/serverAddress.ts";
import { appId, appNameFor, installedAppName } from "./appIdentity.ts";
import { type AppLinks, claimAppLinks } from "./appLinks.ts";
import { installedAppMenu } from "./appMenu.ts";
import { Cache } from "./cache/Cache.ts";
import { cacheFolderName } from "./cache/cacheFiles.ts";
import { nodeChannelSelectionFile } from "./channels/ChannelSelectionFile.ts";
import { Channels } from "./channels/Channels.ts";
import { type ChannelsIpcHandlers, makeChannelsIpcHandlers } from "./channels/channelsIpc.ts";
import { electronChannelsListener } from "./channels/electronServices.ts";
import { isAppSender } from "./appPage.ts";
import { ipcSenderOf } from "./appWindows.ts";
import { makeHealthReport } from "./healthReport.ts";
import { electronJoinListener } from "./invites/electronServices.ts";
import { Join } from "./invites/Join.ts";
import { type JoinIpcHandlers, makeJoinIpcHandlers } from "./invites/joinIpc.ts";
import { electronLiveListener } from "./live/electronServices.ts";
import { Live } from "./live/Live.ts";
import { type LiveIpcHandlers, makeLiveIpcHandlers } from "./live/liveIpc.ts";
import { LiveSocket } from "./live/LiveSocket.ts";
import { electronClipboard, electronMembersListener } from "./members/electronServices.ts";
import { Members } from "./members/Members.ts";
import { makeMembersIpcHandlers, type MembersIpcHandlers } from "./members/membersIpc.ts";
import { electronMessagesListener } from "./messages/electronServices.ts";
import { Messages } from "./messages/Messages.ts";
import { makeMessagesIpcHandlers, type MessagesIpcHandlers } from "./messages/messagesIpc.ts";
import { ServerApi } from "./ServerApi.ts";
import { electronWorkspacesListener } from "./workspaces/electronServices.ts";
import { nodeSelectionFile } from "./workspaces/SelectionFile.ts";
import { Workspaces } from "./workspaces/Workspaces.ts";
import {
  makeWorkspacesIpcHandlers,
  type WorkspacesIpcHandlers,
} from "./workspaces/workspacesIpc.ts";

const rendererFile = path.join(import.meta.dirname, "../renderer/index.html");

/** The page the window loads: the dev server in development, else the packaged file. */
const appPageUrl = () => {
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  return !app.isPackaged && devServerUrl !== undefined
    ? devServerUrl
    : pathToFileURL(rendererFile).href;
};

const createWindow = Effect.sync(() => {
  const mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    title: "Zeke",
    // Hidden until the page has painted, so the empty white window never flashes.
    show: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());

  // The window shows only our own page: no pop-ups, no navigating away.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());

  void mainWindow.loadURL(appPageUrl());
});

/** Starts the runner, the utility process that will run agent tasks. */
const startRunner = Effect.sync(() =>
  utilityProcess.fork(path.join(import.meta.dirname, "runner.js"), [], {
    serviceName: "Zeke runner",
  }),
);

/**
 * Sign-in, accounts, workspaces, members, channels, messages, invites and
 * the live connections, over Electron, the file system, the local cache
 * and the server. The local cache sits under them all, beside the
 * accounts, which delete an account's cache with its sign-in. The
 * workspaces follow the accounts (`Accounts.follow`), the members and
 * channels follow the selected workspace (`Workspaces.follow`), the
 * messages follow the channel on screen (`Channels.follow`), and the live
 * connections follow the workspaces and the channel on screen and call the
 * rest, so each is built on top of the ones it follows.
 */
const servicesLayer = (
  build: DesktopBuild,
  { address: serverAddress, problem, storageFolder }: ServerChoice,
) => {
  // Each server's sign-ins and selection are kept apart; see `serverAddress.ts`.
  const storage = path.join(app.getPath("userData"), storageFolder);
  const server = ServerApi.layer({
    serverAddress,
    scheme: desktopLinkScheme[build],
    fetch: globalThis.fetch,
  });
  // Kept per server like the sign-ins, and per account inside (`Cache.ts`).
  const cache = Cache.layer({ folder: path.join(storage, cacheFolderName) });
  const accounts = Accounts.layer({
    build,
    serverAddress,
    serverProblem: problem,
    pendingSignInLifetime: defaultPendingSignInLifetime,
  }).pipe(
    Layer.provide([
      AccountStore.layer.pipe(
        Layer.provide([
          electronTokenCipher,
          electronAccountFile(path.join(storage, "accounts.json")),
        ]),
      ),
      server,
      electronSystemBrowser,
      electronAccountsListener(appPageUrl()),
    ]),
    Layer.provideMerge(cache),
  );
  const workspaces = Workspaces.layer.pipe(
    Layer.provide([
      server,
      nodeSelectionFile(path.join(storage, "workspace-selection.json")),
      electronWorkspacesListener(appPageUrl()),
    ]),
  );
  const members = Members.layer({ build }).pipe(
    Layer.provide([server, electronMembersListener(appPageUrl()), electronClipboard]),
  );
  const channels = Channels.layer.pipe(
    Layer.provide([
      server,
      nodeChannelSelectionFile(path.join(storage, "channel-selection.json")),
      electronChannelsListener(appPageUrl()),
    ]),
  );
  const messages = Messages.layer.pipe(
    Layer.provide([server, electronSystemBrowser, electronMessagesListener(appPageUrl())]),
  );
  const join = Join.layer.pipe(Layer.provide([server, electronJoinListener(appPageUrl())]));
  const live = Live.layer({ serverAddress }).pipe(
    Layer.provide([server, LiveSocket.layer, electronLiveListener(appPageUrl())]),
  );
  return live.pipe(
    Layer.provideMerge(
      Layer.mergeAll(members, messages.pipe(Layer.provideMerge(channels)), join).pipe(
        Layer.provideMerge(workspaces.pipe(Layer.provideMerge(accounts))),
      ),
    ),
  );
};

/**
 * Answers the window's calls on `channels` with `handlers`, once they are
 * ready, and only for our own page in our own window's main frame; see
 * `isAppSender`.
 */
const answerWindowCalls = <Channel extends string>(
  channels: ReadonlyArray<Channel>,
  handlers: Promise<Record<Channel, (input: unknown) => Effect.Effect<unknown>>>,
) => {
  for (const channel of channels) {
    ipcMain.handle(channel, async (event, input: unknown) => {
      if (!isAppSender(ipcSenderOf(event), appPageUrl())) {
        throw new Error("These calls are answered only for the app's window.");
      }
      const ready = await handlers;
      return Effect.runPromise(ready[channel](input));
    });
  }
};

/** Everything that runs once the app is ready. */
const runApp = (build: DesktopBuild, serverChoice: ServerChoice, appLinks: AppLinks) =>
  Effect.gen(function* () {
    // The window comes first: building the accounts decrypts the saved
    // tokens, which on macOS can wait for a Keychain prompt. Until they are
    // ready, the window's account and workspace calls wait (it shows no
    // accounts yet).
    const accountsHandlers = Promise.withResolvers<AccountsIpcHandlers>();
    const workspacesHandlers = Promise.withResolvers<WorkspacesIpcHandlers>();
    const membersHandlers = Promise.withResolvers<MembersIpcHandlers>();
    const channelsHandlers = Promise.withResolvers<ChannelsIpcHandlers>();
    const messagesHandlers = Promise.withResolvers<MessagesIpcHandlers>();
    const liveHandlers = Promise.withResolvers<LiveIpcHandlers>();
    const joinHandlers = Promise.withResolvers<JoinIpcHandlers>();

    ipcMain.handle(IpcChannel.getHealthReport, () => Effect.runPromise(makeHealthReport));
    answerWindowCalls(accountsChannels, accountsHandlers.promise);
    answerWindowCalls(workspacesChannels, workspacesHandlers.promise);
    answerWindowCalls(membersChannels, membersHandlers.promise);
    answerWindowCalls(channelsChannels, channelsHandlers.promise);
    answerWindowCalls(messagesChannels, messagesHandlers.promise);
    answerWindowCalls(liveChannels, liveHandlers.promise);
    answerWindowCalls(joinChannels, joinHandlers.promise);

    if (build === "installed" && process.platform === "darwin") {
      Menu.setApplicationMenu(Menu.buildFromTemplate(installedAppMenu(installedAppName)));
    }

    yield* startRunner;
    yield* createWindow;

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        Effect.runSync(createWindow);
      }
    });

    return yield* Effect.gen(function* () {
      accountsHandlers.resolve(yield* makeAccountsIpcHandlers);
      workspacesHandlers.resolve(yield* makeWorkspacesIpcHandlers);
      membersHandlers.resolve(yield* makeMembersIpcHandlers);
      channelsHandlers.resolve(yield* makeChannelsIpcHandlers);
      messagesHandlers.resolve(yield* makeMessagesIpcHandlers);
      liveHandlers.resolve(yield* makeLiveIpcHandlers);
      joinHandlers.resolve(yield* makeJoinIpcHandlers);
      // Electron calls this outside this Effect; it runs with its services.
      const runFork = Effect.runForkWith(yield* Effect.context<Accounts | Join>());
      const accounts = yield* Accounts;
      const join = yield* Join;
      // Links that arrived earlier wait in `appLinks` until now.
      appLinks.deliverTo({
        signIn: (code) => runFork(accounts.completeSignIn(code)),
        invite: (code) => runFork(join.receive(code)),
      });

      // Keep the services, and the fibers they started, alive until the app quits.
      return yield* Effect.never;
    }).pipe(Effect.provide(servicesLayer(build, serverChoice)));
  });

// A development run has its own link scheme, so it never takes sign-in
// links away from an installed copy of the app on the same computer.
const build: DesktopBuild = app.isPackaged ? "installed" : "development";

// The name, and the user-data folder named after it, are set first, while
// this file is first evaluated: the single-instance lock and everything the
// app saves live in that folder, and Electron names the Keychain item that
// encrypts the sessions right after that evaluation. See `appNameFor`.
const appName = appNameFor(build);
if (appName !== undefined) {
  app.setName(appName);
  // Electron derives the folder from the name when it is first asked for
  // it; setting it as well means nothing that asked earlier can have fixed
  // the old one. `setPath` wants the folder to exist (Electron's docs).
  const userData = path.join(app.getPath("appData"), appName);
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  app.setPath("userData", userData);
}

const main = Effect.gen(function* () {
  app.setAppUserModelId(appId);

  // The server is decided once, from the environment the app started with.
  const serverChoice = serverAddressFor(build, process.env);
  if (serverChoice.problem !== undefined) {
    yield* Effect.logWarning(serverChoice.problem);
  }

  // Before the app is ready: macOS may deliver a sign-in or invite link
  // while the app is still starting.
  const appLinks = claimAppLinks(desktopLinkScheme[build]);
  if (!appLinks.isOnlyCopy) {
    // Another copy runs; it receives the link through `second-instance`.
    return yield* Effect.sync(() => app.quit());
  }

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  yield* Effect.promise(() => app.whenReady());

  return yield* runApp(build, serverChoice, appLinks);
});

Effect.runFork(
  main.pipe(
    Effect.catchCause((cause) =>
      Effect.logFatal("Zeke Desktop failed to start", cause).pipe(
        Effect.andThen(Effect.sync(() => app.exit(1))),
      ),
    ),
  ),
);
