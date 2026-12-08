// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { WorkspaceStorageViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { storageLineOf, storageUsedWordsOf } from "../src/renderer/lib/workspaceStorage.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * Settings › Messages' "Files" group: the workspace's file storage as a
 * bar and "38.2 GB of 100 GB", for owners and admins. The fake main
 * process records the calls; a test gives the view the real one would
 * answer with.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const engineId = "11111111-1111-4111-8111-111111111111";

type Role = "owner" | "admin" | "member" | "guest";

const workspacesAs = (role: Role): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

const storageView = (
  storage: { usedBytes: number; limitBytes: number; members: number } | null,
  status: "loading" | "loaded" | "unreachable" = storage === null ? "loading" : "loaded",
): WorkspaceStorageViewEncoded => ({
  _tag: "WorkspaceStorageView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status,
    storage: storage === null ? null : { _tag: "WorkspaceStorage", ...storage },
  },
});

const renderMessagesSettings = (role: Role, storage: WorkspaceStorageViewEncoded) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(role),
    channels: emptyChannels,
    messages: emptyMessages,
    workspaceStorage: storage,
  });
  render(<App />);
  return zeke;
};

const openMessages = async (zeke: ReturnType<typeof stubZeke>) => {
  await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
  act(() => zeke.pushOpenSettings("messages"));
  return screen.findByRole("main", { name: "Messages" });
};

describe("Storage in Settings › Messages", () => {
  for (const role of ["owner", "admin"] as const) {
    it(`shows an ${role} the storage as a bar and amounts, read while shown`, async () => {
      const used = { usedBytes: 38_200_000_000, limitBytes: 100_000_000_000, members: 2 };
      const zeke = renderMessagesSettings(role, storageView(used));
      const page = await openMessages(zeke);
      expect(within(page).getByText("Links")).toBeTruthy();
      expect(within(page).getByText("Files")).toBeTruthy();
      const bar = within(page).getByRole("progressbar", { name: "Workspace file storage" });
      expect(bar.getAttribute("aria-valuetext")).toBe("38.2 GB of 100 GB");
      expect(page.textContent).toContain("38.2 GB of 100 GB");
      expect(page.textContent).toContain("38.2% used");
      expect(page.textContent).toContain(
        "50 GB for each of the 2 members, shared by the workspace. Copies of Slack files count. Deleting messages frees space.",
      );
      expect(zeke.workspaceStorageCalls).toContainEqual({
        name: "showWorkspaceStorage",
        shown: true,
      });
      act(() => zeke.pushOpenSettings("general"));
      await screen.findByRole("main", { name: "General" });
      await waitFor(() =>
        expect(zeke.workspaceStorageCalls.at(-1)).toEqual({
          name: "showWorkspaceStorage",
          shown: false,
        }),
      );
    });
  }

  it("says it is loading, then that it is not available when the read failed", async () => {
    const zeke = renderMessagesSettings("owner", storageView(null));
    const page = await openMessages(zeke);
    expect(page.textContent).toContain("Loading…");
    expect(within(page).queryByRole("progressbar")).toBeNull();
    act(() => zeke.pushWorkspaceStorage(storageView(null, "unreachable")));
    expect(page.textContent).toContain("Not available right now");
  });

  it("reads the storage again when the window gets focus", async () => {
    const zeke = renderMessagesSettings("owner", storageView(null));
    await openMessages(zeke);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(zeke.workspaceStorageCalls).toContainEqual({ name: "refreshWorkspaceStorage" });
  });
});

describe("Settings › Messages groups and roles", () => {
  it("shows an owner Links, History and Files, with the warning about a shorter time", async () => {
    const zeke = renderMessagesSettings(
      "owner",
      storageView({ usedBytes: 1, limitBytes: 400_000_000_000, members: 8 }),
    );
    const page = await openMessages(zeke);
    for (const name of ["Links", "History", "Files"]) {
      expect(within(page).getByRole("heading", { level: 2, name })).toBeTruthy();
    }
    expect(within(page).getByRole("switch", { name: "Show link previews" })).toBeTruthy();
    expect(within(page).getByRole("combobox", { name: "Keep messages" })).toBeTruthy();
    expect(page.textContent).toContain(
      "A shorter time permanently deletes older messages and their files for everyone. Zeke asks before saving it.",
    );
    expect(page.textContent).toContain("<1% used");
  });

  for (const role of ["member", "guest"] as const) {
    it(`tells a ${role} only owners and admins change these, with no controls or storage`, async () => {
      const zeke = renderMessagesSettings(
        role,
        storageView({ usedBytes: 1, limitBytes: 50_000_000_000, members: 1 }),
      );
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
      act(() => zeke.pushOpenSettings("messages"));
      expect(
        await screen.findByText("Only owners and admins can change these settings."),
      ).toBeTruthy();
      expect(screen.queryByRole("switch", { name: "Show link previews" })).toBeNull();
      expect(screen.queryByRole("combobox", { name: "Keep messages" })).toBeNull();
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(zeke.workspaceStorageCalls).not.toContainEqual({
        name: "showWorkspaceStorage",
        shown: true,
      });
    });
  }
});

const used = (usedBytes: number, limitBytes = 400_000_000_000) =>
  storageUsedWordsOf({ _tag: "WorkspaceStorage", usedBytes, limitBytes, members: 8 });

describe("The storage line's words", () => {
  it("names the smallest pool for a workspace of one", () => {
    expect(
      storageLineOf({
        _tag: "WorkspaceStorage",
        usedBytes: 0,
        limitBytes: 50_000_000_000,
        members: 1,
      }),
    ).toBe("50 GB for the workspace. Copies of Slack files count. Deleting messages frees space.");
  });

  it("says how full the pool is, never empty while files hold something or full while space remains", () => {
    expect(used(0)).toBe("0% used");
    expect(used(1)).toBe("<1% used");
    expect(used(38_200_000_000)).toBe("9.6% used");
    expect(used(200_000_000_000)).toBe("50% used");
    expect(used(399_900_000_000)).toBe(">99% used");
    expect(used(500_000_000_000)).toBe("100% used");
    expect(used(0, 0)).toBe("100% used");
  });
});
