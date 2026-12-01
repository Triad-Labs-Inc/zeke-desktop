import { app } from "electron";
import path from "node:path";
import type { SignInCodeContents } from "./accounts/signInCode.ts";
import { type AppLink, findAppLink, readAppLink } from "./readAppLink.ts";
import type { SlackFinishCode } from "./slack/slackCode.ts";

/**
 * Makes the operating system hand this app's links to it: sign-in links
 * (`<scheme>://auth/callback#token=<code>`), invite links
 * (`<scheme>://invite#code=<code>`) and Slack finish links
 * (`<scheme>://slack#code=<code>&attempt=<id>`); `readAppLink.ts` reads them. Call it
 * before the app is ready: macOS can send `open-url` while the app is
 * still starting. Links that arrive before {@link AppLinks.deliverTo} is
 * called wait for it.
 *
 * How a link arrives differs per system:
 *
 * - macOS sends `open-url` to the running app, also to one the link has
 *   just started. macOS only lets an app claim schemes in its `Info.plist`,
 *   which an installed build gets from `protocols` in `electron-builder.ts`.
 *   A development run registers the running Electron bundle for
 *   `zeke-desktop-dev` (proven on macOS); if the link still does not
 *   arrive, the sign-in page shows a code to paste, and the invite page
 *   shows the invite code.
 * - Windows and Linux start a second copy of the app with the link as an
 *   argument. The single-instance lock makes that copy quit, and this copy
 *   gets its command line through `second-instance`. When the app was not
 *   running at all, the link is in this copy's own `process.argv`. A
 *   sign-in code then has no pending sign-in, and says so; an invite waits
 *   for the person to sign in and join.
 *
 * Anything that is not one of our links is ignored, and nothing about a
 * link is logged.
 */
export interface AppLinks {
  /** `false` when another copy of the app already runs; quit then. */
  readonly isOnlyCopy: boolean;
  /** Passes each link's code, including any that arrived earlier, to its receiver. */
  deliverTo(receivers: LinkReceivers): void;
}

export interface LinkReceivers {
  readonly signIn: (code: SignInCodeContents) => void;
  readonly invite: (code: string) => void;
  readonly slack: (code: SlackFinishCode) => void;
}

const deliver = (link: AppLink, receivers: LinkReceivers) => {
  if (link.kind === "sign-in") {
    receivers.signIn(link.code);
  } else if (link.kind === "invite") {
    receivers.invite(link.code);
  } else {
    receivers.slack(link.code);
  }
};

/**
 * `showWindow` brings the app's window to the front when a link arrives:
 * restored if minimized, shown if a close hid it, and focused.
 */
export const claimAppLinks = (scheme: string, showWindow: () => void): AppLinks => {
  if (!app.requestSingleInstanceLock()) {
    return { isOnlyCopy: false, deliverTo: () => {} };
  }

  const waiting: Array<AppLink> = [];
  let receivers: LinkReceivers | undefined;
  const receive = (link: AppLink | undefined) => {
    if (link === undefined) {
      return;
    }
    if (receivers === undefined) {
      waiting.push(link);
    } else {
      deliver(link, receivers);
    }
  };

  // In development the executable is Electron itself, so the operating
  // system must start it with this app's folder as its first argument
  // (electron-vite runs `electron .`). Windows uses `path` and `args`.
  // macOS ignores them and registers the running app bundle. Linux ignores
  // them too and looks for a desktop entry that claims the scheme, which a
  // development run does not install: there the link may not reach the app,
  // and the code pasted from the page is the way in.
  const appFolder = process.argv[1];
  const registered =
    process.defaultApp && appFolder !== undefined
      ? app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(appFolder)])
      : app.setAsDefaultProtocolClient(scheme);
  if (!registered) {
    console.warn(`Could not register ${scheme}:// links with the operating system.`);
  }

  app.on("open-url", (event, link) => {
    event.preventDefault();
    showWindow();
    receive(readAppLink(link, scheme));
  });

  app.on("second-instance", (_event, commandLine) => {
    showWindow();
    receive(findAppLink(commandLine, scheme));
  });

  receive(findAppLink(process.argv, scheme));

  return {
    isOnlyCopy: true,
    deliverTo: (newReceivers) => {
      receivers = newReceivers;
      for (const link of waiting.splice(0)) {
        deliver(link, newReceivers);
      }
    },
  };
};
