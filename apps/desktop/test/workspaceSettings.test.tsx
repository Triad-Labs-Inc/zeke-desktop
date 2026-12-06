// @vitest-environment jsdom
import type { WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [
        { id: engineId, name: "Analytical Engine", role },
        { id: otherId, name: "Difference Engine", role: "member" },
      ],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
  notice: null,
});

const singleWorkspaceAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
  notice: null,
});

const afterDeleted: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: otherId, name: "Difference Engine", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: otherId },
  notice: null,
};

const afterLastDeleted: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [] }],
  selected: null,
  notice: null,
};

const sections = () => screen.getByRole("navigation", { name: "Settings sections" });

describe("Delete workspace in Settings › Workspace", () => {
  for (const role of ["owner", "admin"] as const) {
    it(`shows Workspace section to an ${role}, requires exact name match, closes Settings, and switches workspace`, async () => {
      const zeke = stubZeke({
        view: { ...emptyView, accounts: [adaAccount] },
        workspaces: workspacesAs(role),
        answerWorkspaces: { deleteWorkspace: afterDeleted },
      });
      render(<App />);
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
      act(() => zeke.pushOpenSettings("general"));

      const user = userEvent.setup();
      await user.click(await within(sections()).findByRole("button", { name: "Workspace" }));
      const page = await screen.findByRole("main", { name: "Workspace" });
      await user.click(within(page).getByRole("button", { name: "Delete workspace…" }));

      const dialog = await screen.findByRole("dialog");
      expect(
        within(dialog).getByRole("heading", { name: "Delete Analytical Engine?" }),
      ).toBeTruthy();

      const confirmButton = within(dialog).getByRole("button", { name: "Delete workspace" });
      expect(confirmButton.hasAttribute("disabled")).toBe(true);

      const input = within(dialog).getByRole("textbox");
      // Case mismatch and leading/trailing whitespace must not enable submission.
      await user.type(input, "analytical engine");
      expect(confirmButton.hasAttribute("disabled")).toBe(true);
      await user.clear(input);
      await user.type(input, " Analytical Engine ");
      expect(confirmButton.hasAttribute("disabled")).toBe(true);

      await user.clear(input);
      await user.type(input, "Analytical Engine");
      expect(confirmButton.hasAttribute("disabled")).toBe(false);

      await user.click(confirmButton);
      await waitFor(() =>
        expect(zeke.workspaceCalls.filter((call) => call.name === "deleteWorkspace")).toEqual([
          { name: "deleteWorkspace", arguments: [adaAccount.id, engineId] },
        ]),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      // Settings closed and app switched to the remaining workspace.
      await waitFor(() =>
        expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull(),
      );
      expect(
        await screen.findByRole("heading", { level: 2, name: "Difference Engine" }),
      ).toBeTruthy();
    });
  }

  it("handles deleting the last remaining workspace (selected becomes null)", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: singleWorkspaceAs("owner"),
      answerWorkspaces: { deleteWorkspace: afterLastDeleted },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));

    const user = userEvent.setup();
    const page = await screen.findByRole("main", { name: "Workspace" });
    await user.click(within(page).getByRole("button", { name: "Delete workspace…" }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "Analytical Engine");
    await user.click(within(dialog).getByRole("button", { name: "Delete workspace" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull(),
    );
    expect(screen.queryByRole("heading", { level: 2, name: "Analytical Engine" })).toBeNull();
  });

  for (const role of ["member", "guest"] as const) {
    it(`hides Workspace section from a ${role}`, async () => {
      const zeke = stubZeke({
        view: { ...emptyView, accounts: [adaAccount] },
        workspaces: workspacesAs(role),
      });
      render(<App />);
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
      act(() => zeke.pushOpenSettings("general"));
      await screen.findByRole("main", { name: "General" });
      expect(within(sections()).queryByRole("button", { name: "Workspace" })).toBeNull();
    });
  }

  it("closes on Cancel and Escape without deleting, and clears typed input on reopen", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("owner"),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));

    const user = userEvent.setup();
    const page = await screen.findByRole("main", { name: "Workspace" });
    await user.click(within(page).getByRole("button", { name: "Delete workspace…" }));

    let dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "Analytical Engine");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Reopen: input must be reset to empty.
    await user.click(within(page).getByRole("button", { name: "Delete workspace…" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole<HTMLInputElement>("textbox").value).toBe("");

    await user.type(within(dialog).getByRole("textbox"), "Analytical");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(zeke.workspaceCalls.filter((call) => call.name === "deleteWorkspace")).toEqual([]);
  });

  it("disables controls, hides close button, and blocks dismissal while deletion is in flight", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("owner"),
    });
    const pendingDelete = Promise.withResolvers<WorkspacesViewEncoded>();
    window.zeke.deleteWorkspace = (accountId, workspaceId) => {
      zeke.workspaceCalls.push({ name: "deleteWorkspace", arguments: [accountId, workspaceId] });
      return pendingDelete.promise;
    };

    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));

    const user = userEvent.setup();
    const page = await screen.findByRole("main", { name: "Workspace" });
    await user.click(within(page).getByRole("button", { name: "Delete workspace…" }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "Analytical Engine");
    await user.click(within(dialog).getByRole("button", { name: "Delete workspace" }));

    expect(within(dialog).getByRole("button", { name: "Deleting…" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(within(dialog).getByRole("textbox").hasAttribute("disabled")).toBe(true);
    expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();

    // Pressing Escape while pending must keep the dialog open.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeTruthy();

    act(() => {
      zeke.pushWorkspaces(afterDeleted);
      pendingDelete.resolve(afterDeleted);
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows the fallback message when a user is demoted while viewing Settings › Workspace", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("admin"),
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));
    await screen.findByRole("main", { name: "Workspace" });

    act(() => zeke.pushWorkspaces(workspacesAs("member")));
    expect(
      await screen.findByText("Only owners and admins can manage this workspace."),
    ).toBeTruthy();
  });

  it("keeps the dialog open and shows the server notice when deletion fails", async () => {
    const failureNotice = "Only owners and admins can delete this workspace.";
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("admin"),
      answerWorkspaces: {
        deleteWorkspace: { ...workspacesAs("admin"), notice: failureNotice },
      },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));

    const user = userEvent.setup();
    const page = await screen.findByRole("main", { name: "Workspace" });
    await user.click(within(page).getByRole("button", { name: "Delete workspace…" }));

    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByRole("textbox"), "Analytical Engine");
    await user.click(within(dialog).getByRole("button", { name: "Delete workspace" }));

    expect(await within(dialog).findByText(failureNotice)).toBeTruthy();
  });
});

/** `view` with the Analytical Engine's picture at `iconVersion`. */
const withPicture = (view: WorkspacesViewEncoded, iconVersion: number): WorkspacesViewEncoded => ({
  ...view,
  accounts: view.accounts.map((account) => ({
    ...account,
    workspaces: account.workspaces.map((workspace) =>
      workspace.id === engineId ? { ...workspace, iconVersion } : workspace,
    ),
  })),
});

describe("Workspace picture in Settings › Workspace", () => {
  it("uploads a chosen picture for an owner, then offers Change and Remove", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("owner"),
      answerWorkspaces: { setWorkspaceIcon: withPicture(workspacesAs("owner"), 1) },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));
    const page = await screen.findByRole("main", { name: "Workspace" });
    const user = userEvent.setup();

    expect(within(page).queryByRole("button", { name: "Remove" })).toBeNull();
    expect(page.querySelector('[data-slot="workspace-avatar"]')?.textContent).toBe("A");
    expect(within(page).getByRole("button", { name: "Upload picture…" })).toBeTruthy();
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "logo.png", {
      type: "image/png",
    });
    await user.upload(within(page).getByLabelText("Workspace picture"), file);

    await waitFor(() =>
      expect(zeke.workspaceCalls.filter((call) => call.name === "setWorkspaceIcon")).toEqual([
        { name: "setWorkspaceIcon", arguments: [adaAccount.id, engineId, "logo.png"] },
      ]),
    );
    expect(await within(page).findByRole("button", { name: "Change…" })).toBeTruthy();
    expect(page.querySelector('[data-slot="workspace-avatar"] img')).not.toBeNull();
  });

  it("removes the picture for an admin", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: withPicture(workspacesAs("admin"), 2),
      answerWorkspaces: { removeWorkspaceIcon: workspacesAs("admin") },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("workspace"));
    const page = await screen.findByRole("main", { name: "Workspace" });
    const user = userEvent.setup();

    await user.click(within(page).getByRole("button", { name: "Remove" }));
    expect(zeke.workspaceCalls.filter((call) => call.name === "removeWorkspaceIcon")).toEqual([
      { name: "removeWorkspaceIcon", arguments: [adaAccount.id, engineId] },
    ]);
    expect(await within(page).findByRole("button", { name: "Upload picture…" })).toBeTruthy();
    expect(within(page).queryByRole("button", { name: "Remove" })).toBeNull();
  });
});
