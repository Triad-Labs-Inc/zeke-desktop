// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
} from "../src/renderer/components/ui/alert-dialog.tsx";
import { Dialog, DialogContent, DialogTitle } from "../src/renderer/components/ui/dialog.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../src/renderer/components/ui/select.tsx";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Hidden, and nothing that draws one again on focus. */
const expectNoOutline = (element: Element | null) => {
  const classes = element?.className.split(/\s+/) ?? [];
  expect(classes).toContain("outline-hidden");
  expect(classes.filter((name) => /^focus(-visible)?:(outline|ring)/.test(name))).toEqual([]);
};

it("hands the focus to the sidebar when Settings closes, without a frame round it", async () => {
  const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      _tag: "WorkspacesView",
      accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
      selected: { accountId: adaAccount.id, workspaceId: engine.id },
      notice: null,
    },
  });
  const user = userEvent.setup();
  render(<App />);
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });

  // Opened from the menu, with the focus nowhere: there is nothing to give it back to.
  act(() => zeke.pushOpenSettings("general"));
  await screen.findByRole("main", { name: "General" });
  expectNoOutline(screen.getByRole("complementary", { name: "Settings" }));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(sidebar));
  expectNoOutline(sidebar);
});

it("draws no frame round a dialog that has the focus itself", async () => {
  render(
    <Dialog defaultOpen>
      <DialogContent showCloseButton={false} initialFocus="content">
        <DialogTitle>Nothing to press</DialogTitle>
      </DialogContent>
    </Dialog>,
  );
  expectNoOutline(await screen.findByRole("dialog"));
  cleanup();

  render(
    <AlertDialog defaultOpen>
      <AlertDialogContent>
        <AlertDialogTitle>Nothing to press</AlertDialogTitle>
      </AlertDialogContent>
    </AlertDialog>,
  );
  expectNoOutline(await screen.findByRole("alertdialog"));
});

it("draws no frame round a select's list", async () => {
  render(
    <Select defaultOpen defaultValue="one">
      <SelectTrigger aria-label="Which">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="one">One</SelectItem>
      </SelectContent>
    </Select>,
  );
  expectNoOutline((await screen.findByRole("option")).closest('[data-slot="select-content"]'));
});
