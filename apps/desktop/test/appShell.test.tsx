// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  adaInEngine,
  emptyView,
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

describe("AppShell", () => {
  it("shows the onboarding canvas, not an empty rail and sidebar, when no account is signed in", async () => {
    stubZeke();
    render(<App />);

    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull();
    expect(screen.queryByText("No workspace yet")).toBeNull();
    // The strip on top moves the window, clear of the traffic lights.
    expect(document.querySelector(".window-drag")?.className).toContain("h-10");
  });

  it("waits quietly for the workspaces once an account is signed in", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] } });
    render(<App />);

    expect((await screen.findByRole("status")).textContent).toBe("Loading your workspaces…");
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Zeke" })).toBeNull();
    // Nothing in the corner while loading, so a usual launch flashes nothing.
    expect(screen.queryByRole("button", { name: "Account menu" })).toBeNull();
  });

  it("keeps Settings in reach from the canvas's corner", async () => {
    stubZeke();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Continue with Google" });
    const page = await openAccountsSettings(user);
    expect(page.textContent).toContain("No accounts yet.");
    expect(screen.queryByRole("button", { name: /^App status/ })).toBeNull();
  });

  it("renders no App status button on the signed-in rail", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces: adaInEngine });
    render(<App />);
    expect(await screen.findByRole("complementary", { name: "Zeke" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^App status/ })).toBeNull();
  });
});
