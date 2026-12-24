// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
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
    "shows honest unsandboxed user-permissions disclosure and thread-scoped copy for %s",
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

      const fullAccessButton = screen.getByRole("button", { name: "Full access" });
      expect(fullAccessButton.getAttribute("aria-description")).toContain(
        "Runs outside the sandbox with your user permissions",
      );

      await user.click(fullAccessButton);

      expect(screen.getByText("Enable Full access?")).toBeTruthy();
      expect(screen.getByText(/outside the sandbox, with your user permissions/i)).toBeTruthy();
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

    await user.click(screen.getByRole("button", { name: "Full access" }));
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

    await user.click(screen.getByRole("button", { name: "Full access" }));
    expect(
      screen.getByText(/sets Full access as the default for new Studio threads/i),
    ).toBeTruthy();
    expect(screen.getByText(/outside the sandbox, with your user permissions/i)).toBeTruthy();
  });

  it("keeps the 4-button icon pill layout, skips confirmation once acknowledged, and disables unsupported tiers", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn<(mode: StudioPermissionMode) => void>();
    const onAcknowledge = vi.fn<() => void>();

    render(
      <StudioPermissionControl
        mode="supervised"
        provider="claude-code"
        supportedModes={studioProviderPermissionModes["claude-code"]}
        fullAccessAcknowledged={true}
        disabled={false}
        onSelect={onSelect}
        onAcknowledgeFullAccess={onAcknowledge}
      />,
    );

    const group = screen.getByRole("group", { name: "Permissions" });
    expect(group.querySelectorAll("[data-permission-choice]")).toHaveLength(4);
    expect(screen.queryByRole("combobox")).toBeNull();

    const autoButton = screen.getByRole("button", { name: "Auto" });
    expect(autoButton.getAttribute("aria-disabled")).toBe("true");
    await user.click(autoButton);
    expect(onSelect).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Full access" }));
    expect(screen.queryByText("Enable Full access?")).toBeNull();
    expect(onSelect).toHaveBeenCalledWith("full_access");
    expect(onAcknowledge).not.toHaveBeenCalled();
  });
});
