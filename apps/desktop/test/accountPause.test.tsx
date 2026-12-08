// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { NotificationSettingsViewEncoded, UpdatesViewEncoded } from "@zeke/shared";
import { pausedUntilOf } from "@zeke/shared/notifySettings";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { formatUntil } from "../src/renderer/lib/days.ts";
import {
  adaAccount,
  adaInEngine,
  emptyView,
  idleUpdates,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * The account menu's quick Pause notifications and Resume, and the quiet
 * moon on the rail's account button while paused.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const signedIn = { ...emptyView, accounts: [adaAccount] };
const ready: UpdatesViewEncoded = { ...idleUpdates, status: "ready", newVersion: "0.2.0" };

const adaSettings = (pausedUntil: string | null): NotificationSettingsViewEncoded => ({
  _tag: "NotificationSettingsView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      notifyAbout: "direct-and-mentions",
      showMessage: true,
      playSound: true,
      notifyReactions: true,
      pausedUntil,
      saving: false,
      notice: null,
    },
  ],
});

const accountButton = () => screen.getByRole("button", { name: "Account menu" });

/** What describes the account menu's button: its tooltip. */
const accountMenuDescription = () => {
  const id = accountButton().getAttribute("aria-describedby");
  return id === null ? "" : (document.getElementById(id)?.textContent ?? "");
};

const pausedBadge = () => accountButton().querySelector("[data-paused-badge]");

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  return screen.findByRole("menu", { name: "Account menu" });
}

describe("Pause notifications in the account menu", () => {
  it("pauses for a preset, saving the settings whole with the pause's end", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(null),
    });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openMenu(user);
    expect(within(menu).queryByRole("menuitem", { name: /Resume notifications/ })).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: "Pause notifications" }));
    const presets = await screen.findByRole("menu", { name: /^Pause notifications/ });
    expect(
      within(presets)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["For 30 minutes", "For 1 hour", "Until tomorrow"]);
    const before = Date.now();
    await user.click(within(presets).getByRole("menuitem", { name: "For 1 hour" }));
    const after = Date.now();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(zeke.notificationSettingsCalls).toHaveLength(1);
    const call = zeke.notificationSettingsCalls[0]!;
    expect(call.accountId).toBe(adaAccount.id);
    expect({ ...call.settings, pausedUntil: null }).toEqual({
      notifyAbout: "direct-and-mentions",
      showMessage: true,
      playSound: true,
      notifyReactions: true,
      pausedUntil: null,
    });
    const end = Date.parse(call.settings.pausedUntil ?? "");
    expect(end).toBeGreaterThanOrEqual(before + 60 * 60_000);
    expect(end).toBeLessThanOrEqual(after + 60 * 60_000);
  });

  it("saves Until tomorrow as the next morning", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(null),
    });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Pause notifications" }));
    const presets = await screen.findByRole("menu", { name: /^Pause notifications/ });
    await user.click(within(presets).getByRole("menuitem", { name: "Until tomorrow" }));
    expect(zeke.notificationSettingsCalls[0]?.settings.pausedUntil).toBe(
      pausedUntilOf("tomorrow", Date.now()),
    );
  });

  it("while paused, says until when, offers Resume, and marks the button with the moon", async () => {
    const pausedUntil = new Date(Date.now() + 45 * 60_000).toISOString();
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(pausedUntil),
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Account menu" });
    await waitFor(() => expect(pausedBadge()).not.toBeNull());
    expect(accountMenuDescription()).toBe("Account menu · Notifications paused");

    const menu = await openMenu(user);
    expect(within(menu).queryByRole("menuitem", { name: "Pause notifications" })).toBeNull();
    const resume = within(menu).getByRole("menuitem", { name: "Resume notifications" });
    const describedBy = resume.getAttribute("aria-describedby");
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      `Paused until ${formatUntil(pausedUntil, Date.now())}`,
    );
    await user.click(resume);
    expect(zeke.notificationSettingsCalls.map((call) => call.settings.pausedUntil)).toEqual([null]);
    await waitFor(() => expect(pausedBadge()).toBeNull());
    expect(accountMenuDescription()).toBe("Account menu");
  });

  it("keeps the moon and the update dot apart, and both in the tooltip", async () => {
    const pausedUntil = new Date(Date.now() + 10 * 60_000).toISOString();
    stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(pausedUntil),
      updates: ready,
    });
    render(<App />);
    await screen.findByRole("button", { name: "Account menu" });
    await waitFor(() =>
      expect(accountMenuDescription()).toBe("Account menu · Update ready · Notifications paused"),
    );
    const badge = pausedBadge();
    const dot = accountButton().querySelector(".bg-clay");
    expect(badge).not.toBeNull();
    expect(dot).not.toBeNull();
    // The moon on the top corner, the dot on the bottom one.
    expect(badge?.className).toContain("-top-0.5");
    expect(dot?.className).toContain("-bottom-px");
  });

  it("takes the moon away by itself once the pause ends", async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setInterval", "clearInterval", "Date"],
    });
    const pausedUntil = new Date(Date.now() + 20_000).toISOString();
    stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(pausedUntil),
    });
    render(<App />);
    await screen.findByRole("button", { name: "Account menu" });
    await waitFor(() => expect(pausedBadge()).not.toBeNull());
    act(() => {
      vi.advanceTimersByTime(31_000);
    });
    await waitFor(() => expect(pausedBadge()).toBeNull());
    expect(accountMenuDescription()).toBe("Account menu");
  });

  it("offers no pause before the settings have loaded", async () => {
    stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: {
        _tag: "NotificationSettingsView",
        accounts: [{ ...adaSettings(null).accounts[0]!, status: "loading" }],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openMenu(user);
    expect(within(menu).getByRole("menuitem", { name: "Notifications" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Pause notifications" })).toBeNull();
  });

  it("shows the failure notice on the workspace page when a quick pause is refused", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(null),
    });
    const user = userEvent.setup();
    render(<App />);
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Pause notifications" }));
    const presets = await screen.findByRole("menu", { name: /^Pause notifications/ });
    await user.click(within(presets).getByRole("menuitem", { name: "For 30 minutes" }));
    await waitFor(() => expect(pausedBadge()).not.toBeNull());
    // The server refuses: the main process puts the old pause back and explains why.
    act(() =>
      zeke.pushNotificationSettings({
        _tag: "NotificationSettingsView",
        accounts: [
          {
            ...adaSettings(null).accounts[0]!,
            notice: "Zeke could not save your notification settings. Try again.",
          },
        ],
      }),
    );
    await waitFor(() => expect(pausedBadge()).toBeNull());
    expect(screen.getByRole("alert").textContent).toBe(
      "Zeke could not save your notification settings. Try again.",
    );
  });

  it("shows a failed quick pause's notice even while another Settings section is open", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      notificationSettings: adaSettings(null),
    });
    const user = userEvent.setup();
    render(<App />);
    const firstMenu = await openMenu(user);
    await user.click(within(firstMenu).getByRole("menuitem", { name: "Settings" }));
    const general = await screen.findByRole("main", { name: "General" });
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("menuitem", { name: "Pause notifications" }));
    const presets = await screen.findByRole("menu", { name: /^Pause notifications/ });
    await user.click(within(presets).getByRole("menuitem", { name: "For 30 minutes" }));
    act(() =>
      zeke.pushNotificationSettings({
        _tag: "NotificationSettingsView",
        accounts: [
          {
            ...adaSettings(null).accounts[0]!,
            notice: "Zeke could not save your notification settings. Try again.",
          },
        ],
      }),
    );
    await waitFor(() =>
      expect(within(general).getByRole("alert").textContent).toBe(
        "Zeke could not save your notification settings. Try again.",
      ),
    );
  });
});
