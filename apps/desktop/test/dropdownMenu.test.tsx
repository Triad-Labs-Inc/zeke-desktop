// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../src/renderer/components/ui/dropdown-menu.tsx";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();

afterEach(cleanup);

const reason = "Connect your Slack to write in this channel";

/** A small menu: an item off with its reason under it, then one on. */
function renderMenu() {
  const onEdit = vi.fn<() => void>();
  const onCopy = vi.fn<() => void>();
  render(
    <DropdownMenu>
      <DropdownMenuTrigger>More</DropdownMenuTrigger>
      <DropdownMenuContent size="sm">
        <DropdownMenuItem variant="destructive" disabled description={reason} onSelect={onEdit}>
          Delete message…
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onCopy}>
          Copy text
          <DropdownMenuShortcut>C</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  return { onEdit, onCopy };
}

/** Opens the menu and waits for the focus to move into it, which ui-sdk does a moment later. */
async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "More" }));
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  return menu;
}

describe("DropdownMenuItem's description", () => {
  it("names the item by its label and describes it by the description", async () => {
    const user = userEvent.setup();
    renderMenu();
    await openMenu(user);
    const item = screen.getByRole("menuitem", { name: "Delete message…", description: reason });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.hasAttribute("data-described")).toBe(true);
    // The fade is the label's alone; the description is never red.
    expect(item.className).not.toContain("data-disabled:opacity-50");
    const description = document.getElementById(item.getAttribute("aria-describedby")!)!;
    expect(description.className).toContain("text-muted-foreground");
    expect(description.className).toContain("whitespace-normal");
  });

  it("leaves an item without a description as it was", async () => {
    const user = userEvent.setup();
    renderMenu();
    await openMenu(user);
    const item = screen.getByRole("menuitem", { name: "Copy text" });
    expect(item.hasAttribute("aria-describedby")).toBe(false);
    expect(item.hasAttribute("aria-labelledby")).toBe(false);
    expect(item.hasAttribute("data-described")).toBe(false);
    expect(item.className).toContain("data-disabled:opacity-50");
  });

  it("keeps the disabled item reachable with the arrows, and Enter there does nothing", async () => {
    const user = userEvent.setup();
    const { onEdit } = renderMenu();
    await openMenu(user);
    const item = screen.getByRole("menuitem", { name: "Delete message…" });
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(item.hasAttribute("data-highlighted")).toBe(true));
    await user.keyboard("{Enter}");
    await user.click(item);
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("lets typeahead find items by their labels, never by a description", async () => {
    const user = userEvent.setup();
    renderMenu();
    await openMenu(user);
    // "Connect…", the description's first word, is not the described item's.
    await user.keyboard("c");
    const copy = screen.getByRole("menuitem", { name: "Copy text" });
    await waitFor(() => expect(copy.hasAttribute("data-highlighted")).toBe(true));
  });

  it("lets typeahead find a described item by its label", async () => {
    // A menu of its own: a typed search lasts half a second.
    const user = userEvent.setup();
    renderMenu();
    await openMenu(user);
    await user.keyboard("d");
    const remove = screen.getByRole("menuitem", { name: "Delete message…" });
    await waitFor(() => expect(remove.hasAttribute("data-highlighted")).toBe(true));
  });
});
