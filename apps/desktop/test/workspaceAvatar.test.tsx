// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { readWorkspaceIconPictureUrl, workspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { WorkspaceAvatar, workspaceIconSrc } from "../src/renderer/components/workspace-avatar.tsx";
import {
  adaAccount,
  emptyView,
  installDialogShims,
  openWorkspaceSwitcher,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";
const notesId = "00000000-0000-4000-8000-000000000002";
const engineIcon = workspaceIconPictureUrl({
  accountId: adaAccount.id,
  workspaceId: engineId,
  version: 3,
});

const avatarOf = (container: HTMLElement) => {
  const avatar = container.querySelector<HTMLElement>('[data-slot="workspace-avatar"]');
  if (avatar === null) throw new Error("No avatar");
  return avatar;
};

describe("WorkspaceAvatar", () => {
  it("draws the initial when the workspace has no picture", () => {
    const { container } = render(<WorkspaceAvatar name="analytical Engine" />);
    const avatar = avatarOf(container);
    expect(avatar.textContent).toBe("A");
    expect(avatar.querySelector("img")).toBeNull();
    expect(avatar.getAttribute("aria-hidden")).toBe("true");
  });

  it("fills the square with the picture, under a faint inset ring", () => {
    const { container } = render(<WorkspaceAvatar name="Analytical Engine" src={engineIcon} />);
    const avatar = avatarOf(container);
    const picture = avatar.querySelector("img");
    expect(picture?.getAttribute("src")).toBe(engineIcon);
    expect(picture?.getAttribute("alt")).toBe("");
    expect(picture?.className).toContain("object-cover");
    expect(avatar.className).toContain("overflow-hidden");
    const ring = picture?.nextElementSibling;
    expect(ring?.className).toContain("ring-inset");
    expect(ring?.className).toContain("ring-black/6");
    expect(ring?.className).toContain("dark:ring-white/8");
    expect(avatar.textContent).toBe("");
  });

  it("falls back to the initial when the picture does not load, and tries a new picture", () => {
    const { container, rerender } = render(
      <WorkspaceAvatar name="Analytical Engine" src={engineIcon} />,
    );
    fireEvent.error(avatarOf(container).querySelector("img")!);
    expect(avatarOf(container).querySelector("img")).toBeNull();
    expect(avatarOf(container).textContent).toBe("A");

    const newer = workspaceIconPictureUrl({
      accountId: adaAccount.id,
      workspaceId: engineId,
      version: 4,
    });
    rerender(<WorkspaceAvatar name="Analytical Engine" src={newer} />);
    expect(avatarOf(container).querySelector("img")?.getAttribute("src")).toBe(newer);
  });

  it("tries a picture again once it was withheld and comes back", () => {
    const { container, rerender } = render(
      <WorkspaceAvatar name="Analytical Engine" src={engineIcon} />,
    );
    fireEvent.error(avatarOf(container).querySelector("img")!);
    expect(avatarOf(container).querySelector("img")).toBeNull();
    // Its account went offline, then signed in again.
    rerender(<WorkspaceAvatar name="Analytical Engine" />);
    rerender(<WorkspaceAvatar name="Analytical Engine" src={engineIcon} />);
    expect(avatarOf(container).querySelector("img")?.getAttribute("src")).toBe(engineIcon);
  });

  it("retries with bounded backoff while signed in, and recovers immediately when online", () => {
    vi.useFakeTimers();
    const { container } = render(<WorkspaceAvatar name="Analytical Engine" src={engineIcon} />);

    // Fails 4 times (initial + 3 bounded retries): stops scheduling timers after the 3rd retry.
    for (const delay of [2_000, 8_000, 30_000]) {
      fireEvent.error(avatarOf(container).querySelector("img")!);
      expect(avatarOf(container).querySelector("img")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(delay);
      });
      expect(avatarOf(container).querySelector("img")?.getAttribute("src")).toBe(engineIcon);
    }

    fireEvent.error(avatarOf(container).querySelector("img")!);
    expect(avatarOf(container).querySelector("img")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(avatarOf(container).querySelector("img")).toBeNull();

    // Connection recovers while account stayed signed in: tries again immediately.
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    const img = avatarOf(container).querySelector("img");
    expect(img?.getAttribute("src")).toBe(engineIcon);
    // A successful load resets the retry budget for any future transient error.
    fireEvent.load(img!);
    fireEvent.error(img!);
    expect(avatarOf(container).querySelector("img")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(avatarOf(container).querySelector("img")?.getAttribute("src")).toBe(engineIcon);
  });
});

describe("workspaceIconSrc", () => {
  const signedIn = { ...emptyView, accounts: [adaAccount] };

  it("names no picture without a version, and the listed version's address with one", () => {
    expect(workspaceIconSrc(signedIn, adaAccount.id, { id: engineId })).toBeUndefined();
    const src = workspaceIconSrc(signedIn, adaAccount.id, { id: engineId, iconVersion: 3 });
    expect(src).toBe(engineIcon);
    expect(readWorkspaceIconPictureUrl(src!)).toEqual({
      accountId: adaAccount.id,
      workspaceId: engineId,
      version: 3,
    });
  });

  it("names no picture until its account is signed in", () => {
    const pictured = { id: engineId, iconVersion: 3 };
    expect(workspaceIconSrc(undefined, adaAccount.id, pictured)).toBeUndefined();
    for (const status of ["checking", "unreachable", "signed-out"] as const) {
      const view = { ...emptyView, accounts: [{ ...adaAccount, status }] };
      expect(workspaceIconSrc(view, adaAccount.id, pictured)).toBeUndefined();
    }
    // Another account's sign-in is not this one's.
    expect(workspaceIconSrc(signedIn, "grace-id", pictured)).toBeUndefined();
  });
});

describe("The rail's workspace pictures", () => {
  const workspaces: WorkspacesViewEncoded = {
    _tag: "WorkspacesView",
    activeAccountId: adaAccount.id,
    accounts: [
      {
        accountId: adaAccount.id,
        status: "loaded",
        workspaces: [
          { id: engineId, name: "Analytical Engine", role: "owner", iconVersion: 3 },
          { id: notesId, name: "notes", role: "member" },
        ],
      },
    ],
    selected: { accountId: adaAccount.id, workspaceId: engineId },
    notice: null,
  };

  it("shows the picture of the workspace on screen on the rail's button, and each workspace's in the switcher", async () => {
    stubZeke({ view: { ...emptyView, accounts: [adaAccount] }, workspaces });
    const user = userEvent.setup();
    render(<App />);
    const button = await screen.findByRole("button", { name: "Workspace menu" });
    expect(button.querySelector("img")?.getAttribute("src")).toBe(engineIcon);
    const switcher = await openWorkspaceSwitcher(user);
    const engine = within(switcher).getByRole("menuitem", { name: "Analytical Engine" });
    const notes = within(switcher).getByRole("menuitem", { name: "notes" });
    expect(engine.getAttribute("aria-current")).toBe("true");
    expect(engine.querySelector("img")?.getAttribute("src")).toBe(engineIcon);
    expect(notes.getAttribute("aria-current")).toBeNull();
    expect(notes.querySelector("img")).toBeNull();
    expect(notes.textContent).toBe("Nnotes");
  });

  it("on a cold start, shows the initial while the sign-in is checked, then the picture", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [{ ...adaAccount, status: "checking" }] },
      workspaces,
    });
    render(<App />);
    const button = await screen.findByRole("button", { name: "Workspace menu" });
    // Nothing is asked while the main process cannot answer it yet.
    expect(button.querySelector("img")).toBeNull();
    expect(button.textContent).toBe("A");

    act(() => zeke.push({ ...emptyView, accounts: [adaAccount] }));
    const picture = button.querySelector("img");
    expect(picture?.getAttribute("src")).toBe(engineIcon);
  });
});
