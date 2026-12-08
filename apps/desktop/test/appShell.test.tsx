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

const sidebarColumn = () => screen.getByRole("separator", { name: "Resize sidebar" }).parentElement;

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

  it("keeps one consistent sidebar width and active resizer across Home, DMs, Inbox, and Settings", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: adaInEngine,
      sidebarWidth: 264,
    });
    const user = userEvent.setup();
    render(<App />);

    expect(
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" }),
    ).toBeTruthy();
    expect(sidebarColumn()?.style.width).toBe("264px");
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();

    // Switch to DMs: exact same width, resizer still active.
    await user.click(screen.getByRole("button", { name: "DMs" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Direct messages" })).toBeTruthy();
    expect(sidebarColumn()?.style.width).toBe("264px");
    expect(sidebarColumn()?.classList.contains("w-80")).toBe(false);
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();

    // Switch to Inbox: exact same width, resizer still active.
    await user.click(screen.getByRole("button", { name: "Inbox" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Inbox" })).toBeTruthy();
    expect(sidebarColumn()?.style.width).toBe("264px");
    expect(sidebarColumn()?.classList.contains("w-80")).toBe(false);
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();

    // Open Settings: exact same width, resizer still active.
    await user.click(screen.getByRole("button", { name: "Home" }));
    expect(
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" }),
    ).toBeTruthy();
    expect(sidebarColumn()?.style.width).toBe("264px");
    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settings" }));
    expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeTruthy();
    expect(sidebarColumn()?.style.width).toBe("264px");
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();
    expect(zeke.sidebarWidthCalls).toEqual([]);
  });
});
