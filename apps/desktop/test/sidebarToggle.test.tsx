// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import {
  adaAccount,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

import { asksPerson, fakeThread } from "./studioThreadFixtures.ts";
import { stubWindowWidth } from "./windowWidth.ts";

/** Hiding the sidebar for more room: the title bar's button and its key. */

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope = { accountId: adaAccount.id, workspaceId: "w-engine" };

const renderApp = (options: Partial<Parameters<typeof stubZeke>[0]> = {}) => {
  stubZeke({
    sidebarWidth: 320,
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      chats: [
        fakeThread({ id: "Launch plan" }),
        fakeThread({ id: "Pricing ideas", ...asksPerson }),
      ],
    },
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      ...emptyWorkspaces,
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: "w-engine", name: "Analytical Engine", role: "member" }],
        },
      ],
      selected: scope,
    },
    ...options,
  });
  render(<App />);
  return userEvent.setup();
};
const column = () => {
  const found = document.querySelector<HTMLElement>("[data-sidebar-column]");
  if (found === null) throw new Error("No sidebar column");
  return found;
};

/** The one line that says so, wherever it is. */
const lowMemory = () => screen.findByRole("button", { name: "Your Mac is low on memory" });
const dot = () => document.querySelector("[data-sidebar-needs]");

describe("hiding the sidebar", () => {
  it("takes its column away, is remembered, and brings it back as it was", async () => {
    const user = renderApp();
    await user.click(await screen.findByRole("button", { name: "Hide sidebar" }));
    expect(column().hidden).toBe(true);
    cleanup();

    const again = renderApp();
    const show = await screen.findByRole("button", { name: "Show sidebar" });
    expect(column().hidden).toBe(true);
    await again.click(show);
    expect(column().hidden).toBe(false);
    expect(column().style.width).toBe("320px");
  });

  it("works from the keyboard, and never leaves the focus in what it hid", async () => {
    const user = renderApp();
    const hide = await screen.findByRole("button", { name: "Hide sidebar" });
    screen.getByRole("separator", { name: "Resize sidebar" }).focus();
    await user.keyboard("{Control>}.{/Control}");
    expect(column().hidden).toBe(true);
    expect(document.activeElement).toBe(hide);
    await user.keyboard("{Control>}.{/Control}");
    expect(column().hidden).toBe(false);
  });

  it("shows Settings' own sidebar all the same", async () => {
    const user = renderApp();
    await user.click(await screen.findByRole("button", { name: "Hide sidebar" }));
    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settings" }));
    expect(column().hidden).toBe(false);
    const toggle = screen.getByRole("button", { name: "Hide sidebar" });
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    await user.click(toggle);
    expect(column().hidden).toBe(false);
    await user.click(screen.getByRole("button", { name: /^Back/ }));
    expect(column().hidden).toBe(true);
    // Never in the column that is hidden again.
    expect(document.activeElement?.closest("[hidden]")).toBeNull();
  });

  it("says when a thread it hides in Studio needs the person, and nowhere else", async () => {
    const user = renderApp();
    await user.click(await screen.findByRole("button", { name: /^Studio/ }));
    await screen.findByRole("button", { name: /^Pricing ideas/ });
    expect(dot()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(screen.getByRole("button", { name: "Show sidebar, 1 question to answer" })).toBeTruthy();
    expect(dot()).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Home" }));
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeTruthy();
    expect(dot()).toBeNull();
  });

  it("says above the page what only the sidebar said", async () => {
    const user = renderApp({
      studioMachineLoadHandlers: {
        getStudioMachineWarning: () =>
          Promise.resolve({ appearance: 7, memoryLow: true, diskFreeBytes: null }),
      },
    });
    await user.click(await screen.findByRole("button", { name: /^Studio/ }));
    expect(column().contains(await lowMemory())).toBe(true);
    await user.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect((await lowMemory()).closest("[hidden]")).toBeNull();
  });

  it("opens the folded Spaces sidebar in a narrow window, and keeps the setting apart", async () => {
    stubWindowWidth(900);
    const user = renderApp();
    await user.click(await screen.findByRole("button", { name: "Spaces" }));
    expect(column().hidden).toBe(true);
    await user.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(column().hidden).toBe(false);
    await user.keyboard("{Control>}.{/Control}");
    expect(column().hidden).toBe(true);
    await user.click(screen.getByRole("button", { name: "Home" }));
    expect(column().hidden).toBe(false);
  });
});
