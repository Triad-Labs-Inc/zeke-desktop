import type { AccountsViewEncoded, HealthReportEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { vi } from "vitest";
import type { ZekeApi } from "../src/ipc.ts";

/**
 * A stand-in for the preload's `window.zeke`, for window tests in jsdom.
 * Each account call records itself and answers with `answer` (by default
 * the current view); `push` acts as the main process sending a new view.
 * Workspace calls do the same with `workspaces`, `answerWorkspaces` and
 * `pushWorkspaces`.
 */

export const report: HealthReportEncoded = {
  _tag: "HealthReport",
  service: "desktop",
  status: "ok",
  database: "none",
  checkedAt: "2026-11-26T12:00:00.000Z",
};

export const emptyView: AccountsViewEncoded = {
  _tag: "AccountsView",
  server: "configured",
  remembersAccounts: true,
  accounts: [],
  signIn: "idle",
  notice: null,
};

export const adaAccount = {
  id: "ada-id",
  name: "Ada Lovelace",
  email: "ada@test.invalid",
  status: "signed-in",
} as const;

export const graceAccount = {
  id: "grace-id",
  name: "Grace Hopper",
  email: "grace@test.invalid",
  status: "unreachable",
} as const;

export const emptyWorkspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [],
  selected: null,
  notice: null,
};

type AccountsCall =
  "startSignIn" | "cancelSignIn" | "pasteSignInCode" | "checkAccounts" | "signOut";

type WorkspacesCall =
  "refreshWorkspaces" | "createWorkspace" | "renameWorkspace" | "selectWorkspace";

export function stubZeke(
  options: {
    view?: AccountsViewEncoded;
    getHealthReport?: ZekeApi["getHealthReport"];
    /** Answers the first ask for the accounts; defaults to the current view. */
    getAccounts?: ZekeApi["getAccounts"];
    /** The view each call answers with; defaults to the current one. */
    answer?: Partial<Record<AccountsCall, AccountsViewEncoded>>;
    workspaces?: WorkspacesViewEncoded;
    /** Answers the first ask for the workspaces; defaults to the current view. */
    getWorkspaces?: ZekeApi["getWorkspaces"];
    /** The workspaces view each call answers with; defaults to the current one. */
    answerWorkspaces?: Partial<Record<WorkspacesCall, WorkspacesViewEncoded>>;
  } = {},
) {
  let current = options.view ?? emptyView;
  const listeners = new Set<(view: AccountsViewEncoded) => void>();
  const calls: Array<{ name: AccountsCall; argument?: string }> = [];
  let currentWorkspaces = options.workspaces ?? emptyWorkspaces;
  const workspaceListeners = new Set<(view: WorkspacesViewEncoded) => void>();
  const workspaceCalls: Array<{ name: WorkspacesCall; arguments: Array<string> }> = [];

  const respondWorkspaces = (name: WorkspacesCall, ...args: Array<string>) => {
    workspaceCalls.push({ name, arguments: args });
    currentWorkspaces = options.answerWorkspaces?.[name] ?? currentWorkspaces;
    return Promise.resolve(currentWorkspaces);
  };

  const respond = (name: AccountsCall, argument?: string) => {
    calls.push(argument === undefined ? { name } : { name, argument });
    current = options.answer?.[name] ?? current;
    return Promise.resolve(current);
  };

  const zeke: ZekeApi = {
    getHealthReport: options.getHealthReport ?? (() => Promise.resolve(report)),
    getAccounts: options.getAccounts ?? (() => Promise.resolve(current)),
    startSignIn: () => respond("startSignIn"),
    cancelSignIn: () => respond("cancelSignIn"),
    pasteSignInCode: (code) => respond("pasteSignInCode", code),
    checkAccounts: () => respond("checkAccounts"),
    signOut: (accountId) => respond("signOut", accountId),
    onAccountsChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getWorkspaces: options.getWorkspaces ?? (() => Promise.resolve(currentWorkspaces)),
    refreshWorkspaces: () => respondWorkspaces("refreshWorkspaces"),
    createWorkspace: (accountId, name) => respondWorkspaces("createWorkspace", accountId, name),
    renameWorkspace: (accountId, workspaceId, name) =>
      respondWorkspaces("renameWorkspace", accountId, workspaceId, name),
    selectWorkspace: (accountId, workspaceId) =>
      respondWorkspaces("selectWorkspace", accountId, workspaceId),
    onWorkspacesChanged: (listener) => {
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    },
  };
  vi.stubGlobal("zeke", zeke);

  return {
    calls,
    push(view: AccountsViewEncoded) {
      current = view;
      for (const listener of listeners) listener(view);
    },
    workspaceCalls,
    pushWorkspaces(view: WorkspacesViewEncoded) {
      currentWorkspaces = view;
      for (const listener of workspaceListeners) listener(view);
    },
  };
}

/**
 * jsdom has no Web Animations API; ui-sdk asks for running animations
 * before it unmounts a closed dialog. None run here. And jsdom has no
 * showPopover(), so ui-sdk renders dialogs into <body> but still sets the
 * popover attribute, which jsdom's own stylesheet hides: show popovers so
 * dialogs are in the accessibility tree.
 */
export function installDialogShims() {
  Object.defineProperty(Element.prototype, "getAnimations", {
    value: () => [],
    configurable: true,
  });
  document.head.append(
    Object.assign(document.createElement("style"), {
      textContent: "[popover] { display: block; }",
    }),
  );
}
