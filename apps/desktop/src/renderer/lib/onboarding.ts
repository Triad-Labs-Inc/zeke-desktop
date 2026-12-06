import type { AccountsViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { useCallback, useRef, useState } from "react";
import { hasUsableAccount } from "./useAccounts.ts";
import type { PendingInvite } from "./useJoin.ts";
import {
  type AccountWorkspace,
  activeAccountIdOf,
  activeAccountLists,
  allWorkspaces,
  findSelectedEntry,
} from "./workspaces.ts";

/**
 * Where a sign-in made in this run stands, for "Choose where to start":
 *
 * - `idle`: no sign-in to follow up. A run that opens already signed in
 *   stays here, so it restores the remembered workspace as before.
 * - `pending`: no account could be used at some point in this run, so the
 *   next one that can is a fresh sign-in. Its workspaces have not loaded yet.
 * - `launcher`: a fresh sign-in whose account is in two or more
 *   workspaces: the person picks one before the window shows it.
 */
export type FreshSignIn = "idle" | "pending" | "launcher";

/**
 * The next `FreshSignIn` after a change of views. A sign-in that arrives
 * with an invite never opens the launcher: the person came to join that
 * workspace. Lists that are still loading, or that belong to the account
 * from before, decide nothing yet.
 */
export function nextFreshSignIn(
  current: FreshSignIn,
  accounts: AccountsViewEncoded | undefined,
  workspaces: WorkspacesViewEncoded | undefined,
  invite: PendingInvite | null,
): FreshSignIn {
  if (accounts === undefined) {
    return current;
  }
  if (!hasUsableAccount(accounts)) {
    return "pending";
  }
  if (current === "idle" || accounts.signIn !== "idle") {
    return current;
  }
  const lists = activeAccountLists(workspaces);
  if (lists.length === 0 || lists.some((list) => list.status === "loading")) {
    return current;
  }
  const count = allWorkspaces(workspaces).length;
  // Keep waiting if a post-sign-in load (initial or after switching account
  // from the launcher) failed or was unconfirmed with no workspaces, so
  // clicking "Try again" still reaches the launcher once workspaces load.
  if (count === 0 && lists.some((list) => list.status !== "loaded")) {
    return current;
  }
  if (current === "pending") {
    return invite !== null || count < 2 ? "idle" : "launcher";
  }
  return count < 2 || invite?.status === "joined" ? "idle" : "launcher";
}

/**
 * Follows `nextFreshSignIn` through the views. The state moves during the
 * render, not in an effect, so the window never paints the remembered
 * workspace for a frame before the launcher. `dismiss` ends the launcher:
 * the person picked a workspace, created one or switched account.
 */
export function useFreshSignIn(
  accounts: AccountsViewEncoded | undefined,
  workspaces: WorkspacesViewEncoded | undefined,
  invite: PendingInvite | null,
  setup: WorkspaceSetup | null = null,
): { readonly state: FreshSignIn; readonly dismiss: () => void } {
  const [state, setState] = useState<FreshSignIn>("idle");
  const [launcherSelected, setLauncherSelected] = useState<{
    readonly accountId: string;
    readonly workspaceId: string;
  } | null>(null);
  let next = nextFreshSignIn(state, accounts, workspaces, invite);
  const selected = workspaces?.selected ?? null;
  // Once a new workspace is created from the launcher (entering its Slack
  // step), or another workspace in the same account is selected (for example
  // from the Rail while Settings was open), leave the launcher immediately.
  if (
    next === "launcher" &&
    (setup?.stage === "slack" ||
      (launcherSelected !== null &&
        selected !== null &&
        selected.accountId === launcherSelected.accountId &&
        selected.workspaceId !== launcherSelected.workspaceId))
  ) {
    next = "idle";
  }
  if (next !== state) {
    setState(next);
  }
  const nextSelected = next === "launcher" ? selected : null;
  if (
    nextSelected?.accountId !== launcherSelected?.accountId ||
    nextSelected?.workspaceId !== launcherSelected?.workspaceId
  ) {
    setLauncherSelected(nextSelected);
  }
  const dismiss = useCallback(() => setState("idle"), []);
  return { state: next, dismiss };
}

/** What the onboarding canvas shows in place of the workspace. */
export type OnboardingScreen =
  | { readonly kind: "starting" }
  | { readonly kind: "invite" }
  | { readonly kind: "paste-invite" }
  | { readonly kind: "sign-in" }
  | { readonly kind: "signing-in" }
  | { readonly kind: "loading" }
  | { readonly kind: "problem"; readonly problem: string }
  | { readonly kind: "create" }
  | { readonly kind: "launcher" }
  | { readonly kind: "setup"; readonly setup: WorkspaceSetup };

const couldNotLoad = "Zeke could not load your workspaces.";
const couldNotConfirm =
  "Zeke could not confirm your account with the server, so it cannot show or create workspaces yet.";

export interface OnboardingInput {
  readonly accounts: AccountsViewEncoded | undefined;
  readonly workspaces: WorkspacesViewEncoded | undefined;
  /** The workspaces controller's notice: without a view, the main process did not answer. */
  readonly workspacesNotice: string | null;
  readonly hasInvite: boolean;
  readonly pasting: boolean;
  readonly fresh: FreshSignIn;
  /** A workspace being set up from the canvas (`useWorkspaceSetup`), or `null`. */
  readonly setup: WorkspaceSetup | null;
}

/**
 * The onboarding screen, or `null` when there is a workspace to show and
 * the window is the usual rail, sidebar and main area. An invite, or a
 * code being pasted, takes the canvas whenever it shows; outside it, the
 * join dialog opens over the workspace instead.
 *
 * A list that failed or whose account is unconfirmed is never "no
 * workspaces", so it never leads to the create screen.
 */
export function onboardingScreen(input: OnboardingInput): OnboardingScreen | null {
  if (input.accounts === undefined) {
    return { kind: "starting" };
  }
  const plain = baseScreen(input.accounts, input);
  // A setup in progress keeps the canvas over the workspace it created,
  // but never over signing in.
  const base =
    plain?.kind !== "sign-in" && input.setup !== null && setupShows(input.setup, input.workspaces)
      ? ({ kind: "setup", setup: input.setup } as const)
      : plain;
  if (base === null) {
    return null;
  }
  if (input.hasInvite) {
    return { kind: "invite" };
  }
  if (input.pasting) {
    return { kind: "paste-invite" };
  }
  if (input.accounts.signIn !== "idle") {
    return { kind: "signing-in" };
  }
  return base;
}

function baseScreen(
  accounts: AccountsViewEncoded,
  { workspaces, workspacesNotice, fresh }: OnboardingInput,
): OnboardingScreen | null {
  if (!hasUsableAccount(accounts)) {
    return { kind: "sign-in" };
  }
  if (workspaces === undefined) {
    return workspacesNotice === null
      ? { kind: "loading" }
      : { kind: "problem", problem: couldNotLoad };
  }
  const lists = activeAccountLists(workspaces);
  const entries = allWorkspaces(workspaces);
  if (entries.length === 0) {
    if (lists.length > 0 && lists.every((list) => list.status === "loaded")) {
      return { kind: "create" };
    }
    if (lists.length > 0 && lists.every((list) => list.status !== "loading")) {
      const unconfirmed = lists.some((list) => list.status === "unconfirmed");
      return { kind: "problem", problem: unconfirmed ? couldNotConfirm : couldNotLoad };
    }
    return { kind: "loading" };
  }
  if (fresh === "launcher" && entries.length >= 2) {
    return { kind: "launcher" };
  }
  if (fresh === "pending" || findSelectedEntry(workspaces) === undefined) {
    return { kind: "loading" };
  }
  return null;
}

/** Where "Name your workspace" was opened: the first-workspace screen, or "Choose where to start". */
export type WorkspaceSetupOrigin = "first" | "launcher";

/**
 * Creating a workspace from the onboarding canvas, in two steps:
 *
 * - `name`: "Name your workspace", until the create answers. Held from
 *   the moment Create is pressed, so the canvas stays while the main
 *   process selects the new workspace, which would otherwise end
 *   onboarding before step 2.
 * - `slack`: the workspace exists and is selected; "Connect Slack" and,
 *   once connected, the channels to bring in, until the person finishes
 *   or skips.
 */
export type WorkspaceSetup =
  | {
      readonly stage: "name";
      readonly origin: WorkspaceSetupOrigin;
      /** Active account when naming started: switching accounts ends setup. */
      readonly accountId: string | null;
      /** Monotonic id so a late create reply after Back/reset cannot reopen setup. */
      readonly attempt: number;
    }
  | {
      readonly stage: "slack";
      readonly accountId: string;
      readonly workspaceId: string;
    };

/** Whether the canvas shows `setup` now; a `slack` setup shows only while its workspace is selected. */
function setupShows(setup: WorkspaceSetup, workspaces: WorkspacesViewEncoded | undefined) {
  if (setup.stage === "name") {
    return true;
  }
  const selected = findSelectedEntry(workspaces);
  return (
    selected !== undefined &&
    selected.accountId === setup.accountId &&
    selected.workspace.id === setup.workspaceId
  );
}

/**
 * The setup after a change of views: it ends for good when Settings
 * opens, an invite finishes joining, no account can be used, another account
 * becomes active, another workspace is selected, or its workspace is gone
 * from a loaded list, so the canvas never holds someone away from their
 * workspaces. Views still loading decide nothing.
 */
export function nextWorkspaceSetup(
  current: WorkspaceSetup | null,
  accounts: AccountsViewEncoded | undefined,
  workspaces: WorkspacesViewEncoded | undefined,
  settingsOpen: boolean,
  invite: PendingInvite | null = null,
): WorkspaceSetup | null {
  if (current === null) {
    return null;
  }
  if (settingsOpen || invite?.status === "joined") {
    return null;
  }
  if (accounts === undefined) {
    return current;
  }
  if (!hasUsableAccount(accounts)) {
    return null;
  }
  if (workspaces === undefined) {
    return current;
  }
  const activeId = activeAccountIdOf(workspaces);
  if (current.accountId !== null && activeId !== null && activeId !== current.accountId) {
    return null;
  }
  if (current.stage === "name") {
    return current;
  }
  const selected = findSelectedEntry(workspaces);
  if (
    selected !== undefined &&
    (selected.accountId !== current.accountId || selected.workspace.id !== current.workspaceId)
  ) {
    return null;
  }
  const list = workspaces.accounts.find((entry) => entry.accountId === current.accountId);
  if (
    list?.status === "loaded" &&
    !list.workspaces.some((workspace) => workspace.id === current.workspaceId)
  ) {
    return null;
  }
  return current;
}

export interface WorkspaceSetupController {
  readonly setup: WorkspaceSetup | null;
  /** "Name your workspace" opens, or Create was pressed on it; returns its attempt token. */
  readonly begin: (origin: WorkspaceSetupOrigin, accountId?: string | null) => number;
  /** The create for `attempt` answered with `entry` selected: on to "Connect Slack". */
  readonly created: (attempt: number, entry: AccountWorkspace) => void;
  /** Back, a failed create, finishing or skipping: the canvas lets go. */
  readonly end: (attempt?: number) => void;
}

/**
 * Follows `nextWorkspaceSetup` through the views, moving during the
 * render as `useFreshSignIn` does, so the canvas never paints a frame of
 * a setup that has ended.
 */
export function useWorkspaceSetup(
  accounts: AccountsViewEncoded | undefined,
  workspaces: WorkspacesViewEncoded | undefined,
  settingsOpen: boolean,
  invite: PendingInvite | null = null,
): WorkspaceSetupController {
  const [setup, setSetup] = useState<WorkspaceSetup | null>(null);
  const nextAttempt = useRef(0);
  const next = nextWorkspaceSetup(setup, accounts, workspaces, settingsOpen, invite);
  if (next !== setup) {
    setSetup(next);
  }
  const begin = useCallback((origin: WorkspaceSetupOrigin, accountId: string | null = null) => {
    nextAttempt.current += 1;
    const attempt = nextAttempt.current;
    setSetup({ stage: "name", origin, accountId, attempt });
    return attempt;
  }, []);
  const created = useCallback((attempt: number, entry: AccountWorkspace) => {
    setSetup((current) =>
      current?.stage === "name" && current.attempt === attempt
        ? { stage: "slack", accountId: entry.accountId, workspaceId: entry.workspace.id }
        : current,
    );
  }, []);
  const end = useCallback((attempt?: number) => {
    setSetup((current) =>
      attempt === undefined || (current?.stage === "name" && current.attempt === attempt)
        ? null
        : current,
    );
  }, []);
  return { setup: next, begin, created, end };
}
