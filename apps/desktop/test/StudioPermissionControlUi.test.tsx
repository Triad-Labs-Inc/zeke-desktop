// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { type StudioPermissionMode, type StudioProvider, studioProviders } from "@zeke/shared";
import { studioProviderPermissionModes } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPermissionControl } from "../src/renderer/components/studio/studio-permission-control.tsx";
import { installDialogShims } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("StudioPermissionControl UI", () => {
  it.each(studioProviders)(
    "shows labeled dropdown with honest unsandboxed disclosure and thread-scoped copy for %s",
    async (provider: StudioProvider) => {
      const user = userEvent.setup();
      const onSelect = vi.fn<(mode: StudioPermissionMode) => void>();
      const onAcknowledge = vi.fn<() => void>();

      render(
        <StudioPermissionControl
          mode="supervised"
          provider={provider}
          supportedModes={studioProviderPermissionModes[provider]}
          fullAccessAcknowledged={false}
          disabled={false}
          onSelect={onSelect}
          onAcknowledgeFullAccess={onAcknowledge}
        />,
      );

      const trigger = screen.getByRole("button", { name: "Permissions: Supervised" });
      expect(trigger.textContent).toContain("Supervised");
      expect(trigger.getAttribute("data-permission-mode")).toBe("supervised");
      expect(trigger.getAttribute("data-full-access")).toBe("false");

      await user.click(trigger);

      const menu = await screen.findByRole("menu");
      const fullAccessItem = within(menu).getByRole("menuitem", { name: /Full access/i });
      expect(fullAccessItem.textContent).toContain(
        "Runs outside the sandbox with your user permissions",
      );

      await user.click(fullAccessItem);

      expect(screen.getByText("Enable Full access?")).toBeTruthy();
      const dialog = screen.getByRole("alertdialog");
      expect(
        within(dialog)
          .getAllByRole("paragraph")
          .slice(0, 3)
          .map((p) => p.textContent),
      ).toEqual([
        "Agents can edit or delete any file you can and run commands, without asking first.",
        "They can also send messages as you. They still ask before messaging another company, notifying everyone, or posting somewhere else after reading something private.",
        "They can read Zeke’s files on this computer, including saved messages and DMs you didn’t tag.",
      ]);
      // What agents can't do yet is not promised.
      expect(dialog.textContent).not.toMatch(/Spaces?\b/);
      expect(within(dialog).getByRole("button", { name: "Keep Supervised" })).toBeTruthy();
      expect(screen.getByText(/applies to this thread only/i)).toBeTruthy();
      expect(onSelect).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: "Enable Full access" }));
      expect(onAcknowledge).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith("full_access");
    },
  );

  it("cancelling the Full access confirmation keeps the current permission tier", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn<(mode: StudioPermissionMode) => void>();
    const onAcknowledge = vi.fn<() => void>();

    render(
      <StudioPermissionControl
        mode="allow_edits"
        provider="claude-code"
        supportedModes={studioProviderPermissionModes["claude-code"]}
        fullAccessAcknowledged={false}
        disabled={false}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Permissions: Allow edits" });
    expect(trigger.textContent).toContain("Allow edits");

    await user.click(trigger);
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: /Full access/i }));
    await user.click(screen.getByRole("button", { name: "Keep Allow edits" }));

    expect(onAcknowledge).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("explains default-for-new-threads semantics when rendered with scope='default' in Settings", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn<(mode: StudioPermissionMode) => void>();
    const onAcknowledge = vi.fn<() => void>();

    render(
      <StudioPermissionControl
        mode="supervised"
        provider="codex"
        supportedModes={studioProviderPermissionModes.codex}
        fullAccessAcknowledged={false}
        disabled={false}
        scope="default"
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Permissions: Supervised" }));
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: /Full access/i }));

    expect(
      screen.getByText(/New threads start in Full access until you change this/i),
    ).toBeTruthy();
    expect(screen.getByText(/They can also send messages as you/i)).toBeTruthy();
  });

  it("renders concise descriptions, disables unsupported tiers per provider, skips confirmation once acknowledged, and shows a cue for Full access", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn<(mode: StudioPermissionMode) => void>();
    const onAcknowledge = vi.fn<() => void>();

    const { rerender } = render(
      <StudioPermissionControl
        mode="supervised"
        provider="opencode"
        supportedModes={studioProviderPermissionModes.opencode}
        fullAccessAcknowledged={true}
        disabled={false}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Permissions: Supervised" }));
    const menu = await screen.findByRole("menu");
    expect(menu.querySelectorAll("[data-permission-choice]")).toHaveLength(4);
    expect(menu.textContent).toContain("Ask before edits & commands");
    expect(menu.textContent).toContain("Edit freely, ask before riskier commands");

    // Auto is unsupported on OpenCode: stays disabled with clear explanation.
    const autoItem = within(menu).getByRole("menuitem", { name: /Auto/i });
    expect(autoItem.getAttribute("aria-disabled")).toBe("true");
    expect(autoItem.textContent).toContain("OpenCode does not support Auto mode");
    await user.click(autoItem);
    expect(onSelect).not.toHaveBeenCalled();

    // Selecting Full access once acknowledged skips the confirmation dialog.
    await user.click(within(menu).getByRole("menuitem", { name: /Full access/i }));
    expect(screen.queryByText("Enable Full access?")).toBeNull();
    expect(onSelect).toHaveBeenCalledWith("full_access");
    expect(onAcknowledge).not.toHaveBeenCalled();

    // Active Full access renders its cue and labeled trigger.
    rerender(
      <StudioPermissionControl
        mode="full_access"
        provider="opencode"
        supportedModes={studioProviderPermissionModes.opencode}
        fullAccessAcknowledged={true}
        disabled={false}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );
    const fullTrigger = screen.getByRole("button", { name: "Permissions: Full access" });
    expect(fullTrigger.getAttribute("data-full-access")).toBe("true");
    expect(fullTrigger.className).toContain("bg-muted");
  });

  it.each([false, true])(
    "says which permission is on in a tooltip, for an icon alone (off: %s)",
    async (disabled) => {
      const user = userEvent.setup();
      render(
        <StudioPermissionControl
          mode="full_access"
          provider="claude-code"
          supportedModes={studioProviderPermissionModes["claude-code"]}
          fullAccessAcknowledged={true}
          disabled={disabled}
          onSelect={() => undefined}
          onAcknowledgeFullAccess={() => undefined}
        />,
      );
      const trigger = screen.getByRole("button", { name: "Permissions: Full access" });
      await user.hover(trigger);
      expect(await screen.findByText("Permissions: Full access")).toBeTruthy();
      await user.click(trigger);
      expect(screen.queryByRole("menu") === null).toBe(disabled);
    },
  );

  it("resets pending Full access confirmation if disabled while open so it never spontaneously reopens", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn<(mode: StudioPermissionMode) => void>();
    const onAcknowledge = vi.fn<() => void>();

    const { rerender } = render(
      <StudioPermissionControl
        mode="supervised"
        provider="codex"
        supportedModes={studioProviderPermissionModes.codex}
        fullAccessAcknowledged={false}
        disabled={false}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Permissions: Supervised" }));
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: /Full access/i }));
    expect(screen.getByText("Enable Full access?")).toBeTruthy();

    // Disabling closes the dialog; re-enabling must NOT spontaneously reopen it.
    rerender(
      <StudioPermissionControl
        mode="supervised"
        provider="codex"
        supportedModes={studioProviderPermissionModes.codex}
        fullAccessAcknowledged={false}
        disabled={true}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );
    expect(screen.queryByText("Enable Full access?")).toBeNull();

    rerender(
      <StudioPermissionControl
        mode="supervised"
        provider="codex"
        supportedModes={studioProviderPermissionModes.codex}
        fullAccessAcknowledged={false}
        disabled={false}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );
    expect(screen.queryByText("Enable Full access?")).toBeNull();
  });
});
