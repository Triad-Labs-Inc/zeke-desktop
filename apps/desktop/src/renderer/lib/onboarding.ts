import type { AccountsViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { useCallback, useState } from "react";
import { hasUsableAccount } from "./useAccounts.ts";
import type { PendingInvite } from "./useJoin.ts";
import { activeAccountLists, allWorkspaces, findSelectedEntry } from "./workspaces.ts";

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
  if (current === "pending") {
    // Keep waiting if the initial load after sign-in failed or was unconfirmed
    // with no workspaces, so clicking "Try again" still lands on the launcher.
    if (count === 0 && lists.some((list) => list.status !== "loaded")) {
      return "pending";
    }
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
): { readonly state: FreshSignIn; readonly dismiss: () => void } {
  const [state, setState] = useState<FreshSignIn>("idle");
  const next = nextFreshSignIn(state, accounts, workspaces, invite);
  if (next !== state) {
    setState(next);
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
  | { readonly kind: "launcher" };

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
  const base = baseScreen(input);
  if (base === null || base.kind === "starting") {
    return base;
  }
  if (input.hasInvite) {
    return { kind: "invite" };
  }
  if (input.pasting) {
    return { kind: "paste-invite" };
  }
  // Another account is being added, from "Switch account" (the sign-in
  // screen shows its own wait).
  if (base.kind !== "sign-in" && input.accounts?.signIn !== "idle") {
    return { kind: "signing-in" };
  }
  return base;
}

function baseScreen({
  accounts,
  workspaces,
  workspacesNotice,
  fresh,
}: OnboardingInput): OnboardingScreen | null {
  if (accounts === undefined) {
    return { kind: "starting" };
  }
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
