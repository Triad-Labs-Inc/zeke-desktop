import type { AccountsViewEncoded, HealthReportEncoded } from "@zeke/shared";
import { vi } from "vitest";
import type { ZekeApi } from "../src/ipc.ts";

/**
 * A stand-in for the preload's `window.zeke`, for window tests in jsdom.
 * Each account call records itself and answers with `answer` (by default
 * the current view); `push` acts as the main process sending a new view.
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

type AccountsCall =
  "startSignIn" | "cancelSignIn" | "pasteSignInCode" | "checkAccounts" | "signOut";

export function stubZeke(
  options: {
    view?: AccountsViewEncoded;
    getHealthReport?: ZekeApi["getHealthReport"];
    /** Answers the first ask for the accounts; defaults to the current view. */
    getAccounts?: ZekeApi["getAccounts"];
    /** The view each call answers with; defaults to the current one. */
    answer?: Partial<Record<AccountsCall, AccountsViewEncoded>>;
  } = {},
) {
  let current = options.view ?? emptyView;
  const listeners = new Set<(view: AccountsViewEncoded) => void>();
  const calls: Array<{ name: AccountsCall; argument?: string }> = [];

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
  };
  vi.stubGlobal("zeke", zeke);

  return {
    calls,
    push(view: AccountsViewEncoded) {
      current = view;
      for (const listener of listeners) listener(view);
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
