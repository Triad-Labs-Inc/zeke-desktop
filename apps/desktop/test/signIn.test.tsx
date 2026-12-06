// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  adaInEngine,
  emptyView,
  graceAccount,
  installDialogShims,
  openAccountsSettings,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const waiting = { ...emptyView, signIn: "waiting" } as const;

const isDisabled = (element: HTMLElement) =>
  element.hasAttribute("disabled") || element.hasAttribute("data-disabled");

describe("Sign-in on the onboarding canvas", () => {
  it("shows one card, with no rail and no sidebar: Continue with Google and Join team", async () => {
    stubZeke();
    render(<App />);

    const heading = await screen.findByRole("heading", { level: 1, name: "Sign in to Zeke" });
    const card = heading.closest("section");
    if (card === null) throw new Error("no card");
    expect(card.textContent).toContain("Team chat for humans and agents.");
    expect(card.textContent).toContain("Opens your browser to choose your Google account.");
    expect(card.textContent).toContain("Have an invite link or code?");
    expect(card.textContent).not.toMatch(/only way to sign in/i);

    // Google's G, in its four colours.
    const google = within(card).getByRole("button", { name: "Continue with Google" });
    const fills = [...google.querySelectorAll("path")].map((path) => path.getAttribute("fill"));
    expect(fills.toSorted((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual([
      "#34A853",
      "#4285F4",
      "#EA4335",
      "#FBBC05",
    ]);
    // Words only: no ticket icon.
    expect(within(card).getByRole("button", { name: "Join team" }).querySelector("svg")).toBeNull();

    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull();
    expect(screen.queryByText("No workspace yet")).toBeNull();
  });

  it("opens Join with a code from Join team, and Back returns to sign-in", async () => {
    stubZeke();
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Join team" }));
    expect(screen.getByRole("heading", { level: 1, name: "Join with a code" })).toBeTruthy();
    expect(screen.getByText("Paste the invite link or code someone sent you.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "Sign in to Zeke" })).toBeTruthy();
  });

  it("starts a sign-in, then waits for the browser with Paste code, Re-open browser and Cancel", async () => {
    const zeke = stubZeke({ answer: { startSignIn: waiting } });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Continue with Google" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);

    expect(
      screen.getByRole("heading", { level: 1, name: "Finish signing in in your browser" }),
    ).toBeTruthy();
    expect(screen.getByText("Waiting for browser")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Your browser is open");
    expect(screen.getByText(/Didn.t open automatically\?/)).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Paste code" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Re-open browser" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
  });

  it("opens the browser again with Re-open browser, starting the sign-in afresh", async () => {
    const zeke = stubZeke({ view: waiting, answer: { startSignIn: waiting } });
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Re-open browser" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);
    expect(screen.getByRole("textbox", { name: "Paste code" })).toBeTruthy();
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
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
  });

  it("offers no Cancel and no Re-open browser while the code is with the server", async () => {
    stubZeke({ view: { ...emptyView, signIn: "finishing" } });
    render(<App />);
    expect(isDisabled(await screen.findByRole("button", { name: "Cancel" }))).toBe(true);
    expect(isDisabled(screen.getByRole("button", { name: "Re-open browser" }))).toBe(true);
    expect(screen.getByText("Finishing sign-in")).toBeTruthy();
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
      workspaces: adaInEngine,
    });
    const answer = Promise.withResolvers<typeof emptyView>();
    window.zeke.checkAccounts = () => answer.promise;
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    await user.click(within(page).getByRole("button", { name: "Check again" }));
    act(() => zeke.push({ ...emptyView, accounts: [adaAccount] }));
    await act(async () =>
      answer.resolve({ ...emptyView, accounts: [{ ...adaAccount, status: "checking" }] }),
    );
    expect(within(page).getByRole("listitem").textContent).toContain("Signed in");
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
    const button = await screen.findByRole("button", { name: "Continue with Google" });
    expect(isDisabled(button)).toBe(true);
    expect(screen.getByText("This copy of Zeke has no server to sign in to.")).toBeTruthy();
    expect(screen.getByText(/cannot keep your sign-ins safely/)).toBeTruthy();
  });

  it("never shows the words token, session, PKCE or OAuth", async () => {
    stubZeke({ view: waiting });
    render(<App />);
    await screen.findByRole("textbox", { name: "Paste code" });
    expect(document.body.textContent).not.toMatch(/token|session|pkce|oauth/i);
  });
});

describe("Settings' Accounts section", () => {
  it("lists each account with its status, and signs one out", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, graceAccount] },
      workspaces: adaInEngine,
      answer: { signOut: { ...emptyView, accounts: [graceAccount] } },
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    const list = within(page).getByRole("list", { name: "Accounts" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Ada Lovelace");
    expect(rows[0]?.textContent).toContain("ada@test.invalid");
    expect(rows[0]?.textContent).toContain("Signed in");
    expect(rows[1]?.textContent).toContain("Server not reachable");

    await user.click(within(page).getByRole("button", { name: "Sign out ada@test.invalid" }));
    expect(zeke.calls).toEqual([{ name: "signOut", argument: "ada-id" }]);
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("adds an account, and offers Remove for one that is signed out", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount, { ...graceAccount, status: "signed-out" }] },
      workspaces: adaInEngine,
      answer: { startSignIn: { ...waiting, accounts: [adaAccount] } },
    });
    const user = userEvent.setup();
    render(<App />);

    const page = await openAccountsSettings(user);
    expect(within(page).getByRole("button", { name: "Remove grace@test.invalid" })).toBeTruthy();

    await user.click(within(page).getByRole("button", { name: "Add account" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);
    expect(within(page).getByRole("textbox", { name: "Paste code" })).toBeTruthy();
  });
});
