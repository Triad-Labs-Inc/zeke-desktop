// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, UnreadViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/** The cover over the window in Mission Control, and that the app beneath never notices it. */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
});

const here = { accountId: adaAccount.id, workspaceId: "w-engine" };

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: here.workspaceId, name: "Analytical Engine", role: "member" }],
    },
  ],
  selected: here,
};

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    ...here,
    status: "loaded",
    channels: [
      {
        id: "c-general",
        name: "general",
        visibility: "public",
        isGeneral: true,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: null,
      },
    ],
    selectedChannelId: "c-general",
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const unreadWith = (mentionCount: number): UnreadViewEncoded => ({
  _tag: "UnreadView",
  newLine: null,
  workspaces: [
    {
      ...here,
      channels: [{ channelId: "c-general", unreadCount: mentionCount, mentionCount }],
      notifySettings: [],
    },
  ],
});

const openApp = async () => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    unread: unreadWith(3),
  });
  render(<App />);
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /message/i });
  return { zeke, box };
};

const cover = () => screen.queryByTestId("mission-control-scene");

describe("The window in Mission Control", () => {
  it("is covered while it is open, over an app that keeps its focus and its draft", async () => {
    const { zeke, box } = await openApp();
    const user = userEvent.setup();
    await user.click(box);
    await user.keyboard("Half a thought");
    expect(cover()).toBeNull();

    act(() => zeke.pushMissionControl(true));
    expect(cover()?.textContent).toBe("Zeke@#Zeke heardyour name.3 mentions");
    expect(cover()?.getAttribute("aria-hidden")).toBe("true");
    expect(cover()?.querySelector("a, button, input, [tabindex]")).toBeNull();
    // Never in a session replay.
    expect(cover()?.classList.contains("ph-no-capture")).toBe(true);
    // Fading in, the blur would let the messages through at first.
    expect(cover()?.className).not.toMatch(/opacity|transition|animate/);
    expect(document.activeElement).toBe(box);

    act(() => zeke.pushMissionControl(false));
    expect(cover()).toBeNull();
    expect(box.isConnected).toBe(true);
    expect(box.value).toBe("Half a thought");
    expect(document.activeElement).toBe(box);
  });

  it("goes over what is open in the browser's top layer, whatever its z-index", async () => {
    const { zeke } = await openApp();
    // jsdom has no top layer: what matters is that the cover joins it, last.
    const shown = vi.fn<(this: HTMLElement) => void>();
    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      value: shown,
      configurable: true,
    });
    act(() => zeke.pushMissionControl(true));
    expect(shown.mock.contexts).toEqual([cover()]);
    // Any other kind would close the menus beneath it.
    expect(cover()?.getAttribute("popover")).toBe("manual");
  });

  it("covers a workspace that finishes loading while it is open", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: {
        ...emptyWorkspaces,
        accounts: [{ accountId: adaAccount.id, status: "loading", workspaces: [] }],
      },
      channels,
      unread: unreadWith(3),
    });
    render(<App />);
    await screen.findByText("Loading your workspaces…");
    act(() => zeke.pushMissionControl(true));
    act(() => zeke.pushWorkspaces(workspaces));
    await waitFor(() => expect(cover()?.textContent).toContain("3 mentions"));
  });

  it("follows what changes meanwhile", async () => {
    const { zeke } = await openApp();
    act(() => zeke.pushMissionControl(true));
    act(() => zeke.pushUnread(unreadWith(4)));
    await waitFor(() => expect(cover()?.textContent).toContain("4 mentions"));
  });

  it("covers the app with only its name while too little is known", async () => {
    const { zeke } = await openApp();
    act(() => zeke.pushUnread({ _tag: "UnreadView", workspaces: [], newLine: null }));
    act(() => zeke.pushMissionControl(true));
    expect(cover()).not.toBeNull();
    expect(cover()?.textContent).toBe("Zeke");
  });

  it("is gone at the first key, which still reaches the app", async () => {
    const { zeke, box } = await openApp();
    const user = userEvent.setup();
    await user.click(box);
    act(() => zeke.pushMissionControl(true));
    await user.keyboard("a");
    expect(cover()).toBeNull();
    expect(box.value).toBe("a");
  });
});
