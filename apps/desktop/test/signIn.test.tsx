// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { adaAccount, emptyView, graceAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const waiting = { ...emptyView, signIn: "waiting" } as const;

describe("Sign-in in the main area", () => {
  it("starts a sign-in, then offers Paste code and Cancel while the browser is open", async () => {
    const zeke = stubZeke({ answer: { startSignIn: waiting } });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Sign in with Google" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);

    expect(screen.getByRole("status").textContent).toContain("Your browser is open");
    expect(screen.getByRole("textbox", { name: "Paste code" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in with Google" })).toBeNull();
  });

  it("sends the pasted code, from the keyboard", async () => {
    const zeke = stubZeke({ view: waiting });
    const user = userEvent.setup();
    render(<App />);

    const field = await screen.findByRole("textbox", { name: "Paste code" });
    const submit = screen.getByRole("button", { name: "Continue" });
    expect(submit.hasAttribute("disabled") || submit.hasAttribute("data-disabled")).toBe(true);

    await user.click(field);
    await user.keyboard("eyJpZGVudGlmaWVyIjoiYSJ9{Enter}");
    expect(zeke.calls).toEqual([{ name: "pasteSignInCode", argument: "eyJpZGVudGlmaWVyIjoiYSJ9" }]);
  });

  it("cancels the waiting sign-in", async () => {
    const zeke = stubZeke({ view: waiting, answer: { cancelSignIn: emptyView } });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(zeke.calls).toEqual([{ name: "cancelSignIn" }]);
    expect(await screen.findByRole("button", { name: "Sign in with Google" })).toBeTruthy();
  });

  it("offers no Cancel while the code is with the server", async () => {
    stubZeke({ view: { ...emptyView, signIn: "finishing" } });
    render(<App />);
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    expect(cancel.hasAttribute("disabled") || cancel.hasAttribute("data-disabled")).toBe(true);
  });

  it("does not paint a slow first answer over a newer pushed view", async () => {
    const firstAnswer = Promise.withResolvers<typeof emptyView>();
    const zeke = stubZeke({ view: waiting, getAccounts: () => firstAnswer.promise });
    render(<App />);

    // The check at start-up finishes and is pushed before the first answer.
    act(() => zeke.push({ ...emptyView, accounts: [adaAccount] }));
    expect(await screen.findByText("Loading your workspaces…")).toBeTruthy();
    await act(async () => firstAnswer.resolve(waiting));
    expect(screen.queryByRole("textbox", { name: "Paste code" })).toBeNull();
    expect(screen.getByText("Loading your workspaces…")).toBeTruthy();
  });

  it("does not paint a slow action answer over a newer pushed view", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "checking" }] },
    });
    const answer = Promise.withResolvers<typeof emptyView>();
    window.zeke.checkAccounts = () => answer.promise;
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Accounts" }));
    const dialog = await screen.findByRole("dialog", { name: "Accounts" });
    await user.click(within(dialog).getByRole("button", { name: "Check again" }));
    act(() => zeke.push({ ...emptyView, accounts: [adaAccount] }));
    await act(async () =>
      answer.resolve({ ...emptyView, accounts: [{ ...adaAccount, status: "checking" }] }),
    );
    expect(within(dialog).getByRole("listitem").textContent).toContain("Signed in");
  });

  it("shows a problem as a plain sentence", async () => {
    stubZeke({ view: { ...waiting, notice: "That code has expired or was already used." } });
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That code has expired or was already used.",
    );
  });

  it("follows the main process when the browser finishes the sign-in", async () => {
    const zeke = stubZeke({ view: waiting });
    render(<App />);
    await screen.findByRole("textbox", { name: "Paste code" });

    act(() => zeke.push({ ...emptyView, accounts: [adaAccount] }));
    expect(await screen.findByText("Loading your workspaces…")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Paste code" })).toBeNull();
  });

  it("says so when there is no server, and when sign-ins are not remembered", async () => {
    stubZeke({ view: { ...emptyView, server: "none", remembersAccounts: false } });
    render(<App />);
    const button = await screen.findByRole("button", { name: "Sign in with Google" });
    expect(button.hasAttribute("disabled") || button.hasAttribute("data-disabled")).toBe(true);
    expect(screen.getByText("This copy of Zeke has no server to sign in to yet.")).toBeTruthy();
    expect(screen.getByText(/cannot keep your sign-ins safely/)).toBeTruthy();
  });

  it("never shows the words token, session, PKCE or OAuth", async () => {
    stubZeke({ view: waiting });
    render(<App />);
    await screen.findByRole("textbox", { name: "Paste code" });
    expect(document.body.textContent).not.toMatch(/token|session|pkce|oauth/i);
  });
});

describe("The Accounts dialog", () => {
  it("lists each account with its status, and signs one out", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, graceAccount] },
      answer: { signOut: { ...emptyView, accounts: [graceAccount] } },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Accounts" }));
    const dialog = await screen.findByRole("dialog", { name: "Accounts" });
    const list = within(dialog).getByRole("list", { name: "Accounts" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Ada Lovelace");
    expect(rows[0]?.textContent).toContain("ada@test.invalid");
    expect(rows[0]?.textContent).toContain("Signed in");
    expect(rows[1]?.textContent).toContain("Server not reachable");

    await user.click(within(dialog).getByRole("button", { name: "Sign out ada@test.invalid" }));
    expect(zeke.calls).toEqual([{ name: "signOut", argument: "ada-id" }]);
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("adds an account, and offers Remove for one that is signed out", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, { ...graceAccount, status: "signed-out" }] },
      answer: { startSignIn: { ...waiting, accounts: [adaAccount] } },
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Accounts" }));
    const dialog = await screen.findByRole("dialog", { name: "Accounts" });
    expect(within(dialog).getByRole("button", { name: "Remove grace@test.invalid" })).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Add account" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);
    expect(within(dialog).getByRole("textbox", { name: "Paste code" })).toBeTruthy();
  });
});
