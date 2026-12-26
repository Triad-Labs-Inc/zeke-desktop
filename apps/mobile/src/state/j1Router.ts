/**
 * Where the J1 flow (sign in, accept an invite, create or pick a workspace)
 * sends the person, as pure functions of what the app knows. The session
 * provider holds the state; the root layout asks {@link guardRedirect} on
 * every change and replaces the screen when it answers one.
 *
 * - Checking the Keychain: the splash, or wherever a link opened the app.
 * - An invite link waiting: the invite screen, signed in or not. A signed
 *   out person sees what it is for and signs in from there; the invite
 *   waits through the browser sign-in.
 * - Signed out: sign in.
 * - Signed in, no workspace: create one.
 * - Signed in, one workspace: straight into it.
 * - Signed in, two or more: the picker, unless one was entered before.
 */

export type J1Screen =
  "splash" | "sign-in" | "invite" | "create-workspace" | "workspace-picker" | "workspace";

export type SessionPhase = "checking" | "signed-out" | "signed-in";

export type WorkspacesStatus =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly workspaceIds: ReadonlyArray<string> }
  /** Could not be fetched and nothing was cached: the picker shows why, with a retry. */
  | { readonly status: "failed" };

export interface J1State {
  readonly session: SessionPhase;
  readonly workspaces: WorkspacesStatus;
  /** Whether an invite link is waiting to be looked at. */
  readonly hasPendingInvite: boolean;
  /** The workspace the person entered last, if any; it may since have gone. */
  readonly enteredWorkspaceId: string | null;
}

export type J1Destination =
  | { readonly screen: Exclude<J1Screen, "workspace"> }
  | { readonly screen: "workspace"; readonly workspaceId: string };

/**
 * The workspace the person is in: the one they entered, while they are
 * still a member of it, or else their only one.
 */
export const currentWorkspaceId = (state: J1State): string | null => {
  if (state.workspaces.status !== "loaded") {
    return state.workspaces.status === "failed" ? null : state.enteredWorkspaceId;
  }
  const { workspaceIds } = state.workspaces;
  if (state.enteredWorkspaceId !== null && workspaceIds.includes(state.enteredWorkspaceId)) {
    return state.enteredWorkspaceId;
  }
  const [only] = workspaceIds;
  return workspaceIds.length === 1 && only !== undefined ? only : null;
};

/** The screen the person belongs on when nothing else asked for one. */
export const j1Destination = (state: J1State): J1Destination => {
  if (state.session === "checking") {
    return { screen: "splash" };
  }
  if (state.hasPendingInvite) {
    return { screen: "invite" };
  }
  if (state.session === "signed-out") {
    return { screen: "sign-in" };
  }
  if (state.workspaces.status === "loading") {
    return { screen: "splash" };
  }
  if (state.workspaces.status === "failed") {
    return { screen: "workspace-picker" };
  }
  const workspaceId = currentWorkspaceId(state);
  if (workspaceId !== null) {
    return { screen: "workspace", workspaceId };
  }
  return state.workspaces.workspaceIds.length === 0
    ? { screen: "create-workspace" }
    : { screen: "workspace-picker" };
};

/** Whether the person may stay on `screen`, which they may have opened themselves. */
const mayStay = (state: J1State, screen: J1Screen): boolean => {
  if (state.session === "checking") {
    // Nothing is known yet: the app opens on the splash, or on the screen a
    // link asked for, and waits there.
    return true;
  }
  if (state.hasPendingInvite) {
    return screen === "invite";
  }
  if (state.session === "signed-out") {
    return screen === "sign-in";
  }
  switch (screen) {
    case "create-workspace":
    case "workspace-picker":
      // Opened from the workspace switcher, or step 2 of creating one.
      return true;
    case "workspace":
      return currentWorkspaceId(state) !== null;
    default:
      // The splash, sign-in and the invite are for before this point.
      return false;
  }
};

/**
 * Where to send the person from `screen`, or `null` to leave them there.
 * A signed-in person on the splash while workspaces load stays put.
 */
export const guardRedirect = (state: J1State, screen: J1Screen): J1Destination | null => {
  if (mayStay(state, screen)) {
    return null;
  }
  const destination = j1Destination(state);
  return destination.screen === screen ? null : destination;
};

/** The Expo Router path of each screen. */
export const screenPaths: Readonly<Record<J1Screen, string>> = {
  splash: "/",
  "sign-in": "/sign-in",
  invite: "/invite",
  "create-workspace": "/create-workspace",
  "workspace-picker": "/workspace-picker",
  workspace: "/home",
};

/** The screen at the first route segment Expo Router reports, or `undefined` for one J1 does not guard. */
export const screenOfSegments = (segments: ReadonlyArray<string>): J1Screen | undefined => {
  const [first] = segments;
  switch (first) {
    case undefined:
    case "index":
      return "splash";
    case "sign-in":
      return "sign-in";
    case "invite":
      return "invite";
    case "create-workspace":
      return "create-workspace";
    case "workspace-picker":
      return "workspace-picker";
    case "(tabs)":
    case "channel":
    case "channels":
    case "doc":
    case "docs-settings":
    case "drafts":
    case "invites":
    case "later":
    case "members":
    case "notification-settings":
    case "personal":
    case "search":
    case "share":
    case "shared-with-me":
    case "slack-settings":
    case "space":
    case "threads":
    case "workspace-settings":
    case "you":
      return "workspace";
    default:
      return undefined;
  }
};

/** A push's tap the session checked and the screens have yet to open (`SessionSnapshot.pendingPush`). */
export interface PendingPush {
  /** Grows with every tap, so one tap is opened once. */
  readonly id: number;
  readonly workspaceId: string;
  /** The channel or thread route to open. */
  readonly path: string;
}

export type PushNavigationAction =
  /** Leave the picker (or creating a workspace) for the workspace the tap entered. */
  | { readonly kind: "enter-workspace" }
  /** Open the tap's channel or thread, once. */
  | { readonly kind: "open"; readonly id: number; readonly path: string };

/**
 * What the root layout does for a checked push tap from `screen`: from the
 * picker or "create a workspace" it first goes into the workspace (the
 * session already entered the tap's), then, in the workspace, opens the
 * channel or thread once. Anywhere else (the splash, sign-in, an invite)
 * the tap waits.
 */
export const pushNavigationAction = (
  screen: J1Screen | undefined,
  pending: PendingPush | null,
): PushNavigationAction | null => {
  if (pending === null) {
    return null;
  }
  switch (screen) {
    case "workspace-picker":
    case "create-workspace":
      return { kind: "enter-workspace" };
    case "workspace":
      return { kind: "open", id: pending.id, path: pending.path };
    default:
      return null;
  }
};
