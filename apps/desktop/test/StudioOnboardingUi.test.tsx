// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerProviderCapability,
  StudioChat,
  StudioProvider,
  StudioScope,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSettings } from "../src/renderer/components/studio-settings.tsx";
import { StudioModelPicker } from "../src/renderer/components/studio/studio-model-picker.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import {
  type StudioProviderActionHandler,
  StudioProviderSetupCard,
} from "../src/renderer/components/studio/studio-provider-setup.tsx";
import { OpenSettingsContext } from "../src/renderer/lib/openSettings.ts";
import type { SettingsSection } from "../src/renderer/lib/settingsSections.ts";
import { buildRunTarget, readOnboardingCompleted } from "../src/renderer/lib/studioModels.ts";
import { studioStore, useStudioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioCliUpdate,
  StudioProviderActionRequest,
  StudioSnapshot,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot, type FakeStudioOptions } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const readyCap = (provider: StudioProvider): RunnerProviderCapability => {
  const model =
    provider === "claude-code" ? "claude-sonnet-4-6" : provider === "codex" ? "gpt-5.4" : "gemini";
  return {
    provider,
    driverKind: provider,
    providerInstanceId: `${provider}:default`,
    status: "ready",
    binaryPath: `/usr/local/bin/${provider}`,
    version: "9.9.9",
    minimumVersion: "1.0.0",
    configDir: null,
    models: [model],
    modelInfos: [{ id: model, label: `${provider} model`, description: null, isDefault: true }],
    installCommand: `install ${provider}`,
    authCommand: `login ${provider}`,
    detail: null,
  };
};

const capWith = (
  provider: StudioProvider,
  patch: Partial<RunnerProviderCapability>,
): RunnerProviderCapability => {
  const { modelInfos: _dropped, ...base } = readyCap(provider);
  return { ...base, models: [], ...patch };
};

const freshMacCaps: ReadonlyArray<RunnerProviderCapability> = [
  capWith("claude-code", { status: "not_installed", binaryPath: null, version: null }),
  capWith("codex", { status: "signed_out" }),
  capWith("antigravity", { status: "not_installed", binaryPath: null, version: null }),
];

const makeChat = (chatId: string): StudioChat => ({
  chatId,
  title: "Earlier thread",
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: null,
  codebaseId: null,
  executionMode: "project_only" as const,
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

const mount = async (
  snapshot: StudioSnapshot,
  handlers: FakeStudioOptions["studioHandlers"] = {},
) => {
  const zeke = stubZeke({ studioSnapshot: snapshot, studioHandlers: handlers });
  const user = userEvent.setup();
  render(<StudioPage />);
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return { zeke, user };
};

const snapshotWith = (overrides: Partial<StudioSnapshot>): StudioSnapshot => ({
  ...emptyStudioSnapshot(scopeA),
  scopeRevision: 1,
  ...overrides,
});

const isActionRequest = (value: unknown): value is StudioProviderActionRequest =>
  typeof value === "object" && value !== null && "provider" in value && "action" in value;

const providerActions = (zeke: {
  studioCalls: ReadonlyArray<{ name: string; args: ReadonlyArray<unknown> }>;
}): ReadonlyArray<StudioProviderActionRequest> =>
  zeke.studioCalls
    .filter((call) => call.name === "triggerStudioProviderAction")
    .map((call) => call.args[0])
    .filter(isActionRequest);

const capabilityProbes = (zeke: {
  studioCalls: ReadonlyArray<{ name: string; args: ReadonlyArray<unknown> }>;
}) => zeke.studioCalls.filter((call) => call.name === "getStudioCapabilities");

describe("Studio first-run setup", () => {
  it("offers the one-click fast path when a tool is already signed in, and only a click completes setup", async () => {
    const { user } = await mount(
      snapshotWith({
        capabilities: [
          readyCap("claude-code"),
          readyCap("codex"),
          capWith("antigravity", { status: "not_installed" }),
        ],
      }),
    );

    const setup = await screen.findByRole("region", { name: "Set up Studio" });
    expect(setup.textContent).toContain("Only you");
    expect(
      within(setup).getByRole("heading", { name: "We found Claude & ChatGPT ready on this Mac" }),
    ).toBeTruthy();
    // Detection is not consent: nothing completed yet, and no CLI jargon on the main path.
    expect(studioStore.getState().onboardingCompleted).toBe(false);
    expect(readOnboardingCompleted(scopeA)).toBe(false);
    expect(setup.textContent).not.toMatch(/Claude Code|Codex|Antigravity|CLI/);
    // The old cold card is not shown on top of setup.
    expect(screen.queryByRole("region", { name: "Claude setup" })).toBeNull();

    await user.click(within(setup).getByRole("button", { name: /Start using Studio with Claude/ }));

    expect(studioStore.getState().onboardingCompleted).toBe(true);
    expect(readOnboardingCompleted(scopeA)).toBe(true);
    expect(screen.queryByRole("region", { name: "Set up Studio" })).toBeNull();
    expect(await screen.findByRole("region", { name: "Studio home" })).toBeTruthy();
    expect(studioStore.getState().selectedProvider).toBe("claude-code");
  });

  it("walks a fresh Mac through choosing AI, a plain-English disclosure, and live setup that starts as soon as one is ready", async () => {
    let caps = freshMacCaps;
    const { zeke, user } = await mount(snapshotWith({ capabilities: caps }), {
      getStudioCapabilities: () => Promise.resolve(caps),
    });

    const setup = await screen.findByRole("region", { name: "Set up Studio" });
    expect(
      within(setup).getByRole("heading", { name: "Which AI do you already use?" }),
    ).toBeTruthy();
    const choices = within(setup).getAllByRole("checkbox");
    expect(choices.map((choice) => choice.textContent)).toEqual([
      expect.stringContaining("Claude"),
      expect.stringContaining("ChatGPT"),
      expect.stringContaining("Antigravity"),
    ]);
    expect(setup.textContent).not.toMatch(/Claude Code|Codex|Google Gemini|CLI/);

    // Disclosures stay collapsed until asked for.
    expect(within(setup).queryByText(/command-line tool/)).toBeNull();
    await user.click(
      within(setup).getByRole("button", {
        name: "Using OpenCode, Pi, or another developer tool?",
      }),
    );
    expect(within(setup).getByText(/command-line tool/)).toBeTruthy();
    expect(within(setup).getByRole("checkbox", { name: /OpenCode/ })).toBeTruthy();
    expect(within(setup).getByRole("checkbox", { name: /Pi/ })).toBeTruthy();
    await user.click(within(setup).getByRole("button", { name: "Don't have an account yet?" }));
    // Only the AIs people hold an account with; OpenCode and Pi bring their own keys instead.
    expect(within(setup).queryByRole("button", { name: "Learn about OpenCode" })).toBeNull();
    expect(within(setup).queryByRole("button", { name: "Learn about Pi" })).toBeNull();
    await user.click(
      within(setup).getByRole("button", { name: "Bring your own API keys or local models" }),
    );
    expect(setup.textContent).toContain("OpenCode and Pi are open source");
    await user.click(within(setup).getByRole("button", { name: "Learn about OpenCode" }));
    expect(providerActions(zeke).at(-1)).toMatchObject({
      provider: "opencode",
      action: "open_install_url",
    });
    await user.click(within(setup).getByRole("button", { name: "Learn about ChatGPT" }));
    expect(providerActions(zeke).at(-1)).toMatchObject({
      provider: "codex",
      action: "open_install_url",
    });

    const continueButton = within(setup).getByRole("button", { name: "Choose at least one" });
    expect(continueButton.hasAttribute("disabled")).toBe(true);
    await user.click(within(setup).getByRole("checkbox", { name: /Claude/ }));
    await user.click(within(setup).getByRole("checkbox", { name: /ChatGPT/ }));
    await user.click(within(setup).getByRole("button", { name: "Set up Claude & ChatGPT" }));

    // Step 2: three plain-English points, with what each chosen AI needs.
    expect(within(setup).getByRole("heading", { name: "Before we start" })).toBeTruthy();
    expect(setup.textContent).toContain("Everything happens on this Mac");
    expect(setup.textContent).toContain("never stores your passwords or tokens");
    expect(setup.textContent).toContain("Nothing installs or signs in until you click");
    const needs = within(setup).getByRole("list", { name: "What each AI needs" });
    expect(needs.textContent).toContain(
      "Claude — Studio installs its command-line tool, then opens sign-in in your browser",
    );
    expect(needs.textContent).toContain("ChatGPT — Sign in, in your browser");
    await user.click(within(setup).getByRole("button", { name: "Continue" }));

    // Step 3: live, non-blocking setup cards; nothing ready yet, so no Start button.
    expect(within(setup).getByRole("region", { name: "Claude setup" })).toBeTruthy();
    expect(within(setup).getByRole("region", { name: "ChatGPT setup" })).toBeTruthy();
    expect(within(setup).queryByRole("button", { name: /Start using Studio/ })).toBeNull();
    // Nothing was installed or rechecked without a click.
    expect(providerActions(zeke).map((a) => a.action)).toEqual([
      "open_install_url",
      "open_install_url",
    ]);

    // The person signs in to ChatGPT in Terminal and returns to the window: focus re-reads.
    caps = freshMacCaps.map((cap) => (cap.provider === "codex" ? readyCap("codex") : cap));
    const probesBefore = capabilityProbes(zeke).length;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const start = await within(setup).findByRole("button", {
      name: /Start using Studio with ChatGPT/,
    });
    expect(
      capabilityProbes(zeke)
        .slice(probesBefore)
        .map((call) => call.args[0]),
    ).toEqual([true]);
    expect(providerActions(zeke).some((a) => a.action === "recheck")).toBe(false);
    expect(setup.textContent).toContain("You can finish Claude later in Settings › Studio.");

    await user.click(start);
    expect(studioStore.getState().onboardingCompleted).toBe(true);
    expect(studioStore.getState().selectedProvider).toBe("codex");
    expect(await screen.findByRole("region", { name: "Studio home" })).toBeTruthy();
  });

  it("says what each choice runs on: an account, keys, or both", async () => {
    const { user } = await mount(snapshotWith({ capabilities: freshMacCaps }));
    const setup = await screen.findByRole("region", { name: "Set up Studio" });
    await user.click(
      within(setup).getByRole("button", {
        name: "Using OpenCode, Pi, or another developer tool?",
      }),
    );
    await user.click(within(setup).getByRole("checkbox", { name: /OpenCode/ }));
    await user.click(within(setup).getByRole("button", { name: "Set up OpenCode" }));
    expect(setup.textContent).toContain("with your own API keys or local models.");

    await user.click(within(setup).getByRole("button", { name: "Back" }));
    await user.click(within(setup).getByRole("checkbox", { name: /Claude/ }));
    await user.click(within(setup).getByRole("button", { name: "Set up Claude & OpenCode" }));
    expect(setup.textContent).toContain("with your own account, API keys, or local models.");
  });

  it("throttles window-focus rechecks and never calls the session-retiring recheck action", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { zeke } = await mount(snapshotWith({ capabilities: freshMacCaps }));
    await screen.findByRole("region", { name: "Set up Studio" });
    const before = capabilityProbes(zeke).length;

    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(capabilityProbes(zeke).length).toBe(before + 1));
    expect(capabilityProbes(zeke).at(-1)?.args[0]).toBe(true);

    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + 5_000);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(capabilityProbes(zeke).length).toBe(before + 2));
    expect(providerActions(zeke)).toEqual([]);
  });

  it("never stops existing users: any chat skips setup and keeps the composer ready", async () => {
    await mount(
      snapshotWith({
        capabilities: [readyCap("claude-code")],
        chats: [
          {
            chat: makeChat("c-1"),
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
      }),
    );
    expect(await screen.findByRole("region", { name: "Studio home" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Set up Studio" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message Studio" })).toBeTruthy();
  });
});

describe("Studio home", () => {
  it("shows four starters that open New project or fill the composer, and a sticky permissions hint", async () => {
    window.localStorage.setItem(
      `zeke.studio.onboardingCompleted.v1:${scopeA.accountId}:${scopeA.workspaceId}`,
      "true",
    );
    const { user } = await mount(snapshotWith({ capabilities: [readyCap("claude-code")] }));
    const home = await screen.findByRole("region", { name: "Studio home" });
    const starters = [
      "Create a project",
      "Draft a slide deck",
      "Build a spreadsheet",
      "Write a brief or memo",
    ];
    for (const name of starters) {
      expect(within(home).getByRole("button", { name: new RegExp(name) })).toBeTruthy();
    }
    expect(home.querySelector("[data-studio-permissions-hint]")?.textContent).toContain(
      "Permissions: Supervised",
    );
    // 1px borders only: no colored left-border accent stripes on the starter cards.
    for (const card of within(home).getAllByRole("button")) {
      expect(card.className).not.toMatch(/border-l-\d|border-l-(clay|primary|online)/);
    }

    const composer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });
    await user.click(within(home).getByRole("button", { name: /Draft a slide deck/ }));
    expect(composer.value).toBe("Draft a 6-slide deck about ");
    await user.click(within(home).getByRole("button", { name: /Build a spreadsheet/ }));
    expect(composer.value).toBe("Build a spreadsheet that tracks ");
    await user.click(within(home).getByRole("button", { name: /Write a brief or memo/ }));
    expect(composer.value).toBe("Write a one-page brief about ");

    await user.click(within(home).getByRole("button", { name: /Create a project/ }));
    expect(await screen.findByRole("dialog", { name: "New project" })).toBeTruthy();
  });
});

const renderCard = (
  provider: StudioProvider,
  capability: RunnerProviderCapability | undefined,
  probing = false,
) => {
  const onAction = vi.fn<StudioProviderActionHandler>(async () =>
    Promise.resolve({ copiedText: "copied" }),
  );
  render(
    <StudioProviderSetupCard
      provider={provider}
      capability={capability}
      probing={probing}
      onAction={onAction}
    />,
  );
  return onAction;
};

describe("Studio recovery cards", () => {
  it("covers all six non-ready states in plain English with only safe, explicit actions", async () => {
    const user = userEvent.setup();

    // 1a. Not installed (non-curl provider Pi): download page and a Terminal command, never an automatic install.
    let onAction = renderCard(
      "pi",
      capWith("pi", { status: "not_installed", binaryPath: null, version: null }),
    );
    let card = screen.getByRole("region", { name: "Pi setup" });
    expect(card.textContent).toContain("will not install it automatically");
    await user.click(within(card).getByRole("button", { name: "Open download page" }));
    expect(onAction).toHaveBeenLastCalledWith("pi", "open_install_url");
    cleanup();

    // 1b. Not installed (curl-installable provider Claude): one-click Install button + Prefer Terminal? disclosure.
    onAction = renderCard(
      "claude-code",
      capWith("claude-code", { status: "not_installed", binaryPath: null, version: null }),
    );
    card = screen.getByRole("region", { name: "Claude setup" });
    expect(card.textContent).toContain("Set up Claude");
    expect(within(card).getByRole("button", { name: "Set up Claude" })).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Use Terminal instead" }));
    await user.click(within(card).getByRole("button", { name: "Copy install command" }));
    expect(onAction).toHaveBeenLastCalledWith("claude-code", "copy_install");
    cleanup();

    // 2. Update required: found vs required version.
    renderCard(
      "codex",
      capWith("codex", {
        status: "unsupported_version",
        version: "0.5.0",
        minimumVersion: "1.2.0",
      }),
    );
    card = screen.getByRole("region", { name: "ChatGPT setup" });
    expect(card.textContent).toContain("Update ChatGPT to 1.2.0 or newer");
    expect(card.textContent).toContain("Found version 0.5.0");
    cleanup();

    // 3. Signed out: one button, with the command a click away.
    onAction = renderCard("codex", capWith("codex", { status: "signed_out" }));
    card = screen.getByRole("region", { name: "ChatGPT setup" });
    expect(card.textContent).toContain("Zeke never sees your password or tokens");
    expect(within(card).getByRole("button", { name: "Sign in to ChatGPT" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Copy sign-in command" })).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Use Terminal instead" }));
    await user.click(within(card).getByRole("button", { name: "Copy sign-in command" }));
    expect(onAction).toHaveBeenLastCalledWith("codex", "copy_login");
    cleanup();

    // OpenCode and Pi have no account to sign in to: they ask for a key or a local model.
    for (const provider of ["opencode", "pi"] as const) {
      renderCard(provider, capWith(provider, { status: "signed_out" }));
      card = screen.getByRole("region", { name: /setup$/ });
      expect(card.textContent).toContain("your own API keys or local models");
      expect(card.textContent).not.toMatch(/sign in|sign-in|browser/i);
      cleanup();
    }

    // 4. Disconnected: one click to Connect.
    onAction = renderCard("codex", capWith("codex", { status: "disconnected" }));
    card = screen.getByRole("region", { name: "ChatGPT setup" });
    expect(card.textContent).toContain("ChatGPT is disconnected from Studio");
    await user.click(within(card).getByRole("button", { name: "Connect ChatGPT" }));
    expect(onAction).toHaveBeenLastCalledWith("codex", "connect");
    cleanup();

    // 5. Unavailable: plain troubleshooting and Check again.
    onAction = renderCard("claude-code", undefined, false);
    card = screen.getByRole("region", { name: "Claude setup" });
    expect(card.getAttribute("data-recovery-kind")).toBe("unavailable");
    expect(card.textContent).toContain("Studio can't reach Claude right now");
    await user.click(within(card).getByRole("button", { name: "Check again" }));
    expect(onAction).toHaveBeenLastCalledWith("claude-code", "recheck");
    cleanup();

    // 6. Probing: calm loading, no buttons.
    renderCard("claude-code", undefined, true);
    card = screen.getByRole("region", { name: "Claude setup" });
    expect(card.getAttribute("aria-busy")).toBe("true");
    expect(card.textContent).toContain("Looking for Claude on this Mac");
    expect(within(card).queryAllByRole("button")).toEqual([]);
  });
});

const mountSettings = async (caps: ReadonlyArray<RunnerProviderCapability>) => {
  let current = caps;
  const zeke = stubZeke({
    studioSnapshot: snapshotWith({ capabilities: current }),
    studioHandlers: {
      triggerStudioProviderAction: async (request) => {
        if (request.action === "copy_logout") {
          return { ok: true, data: { copiedText: "logout" } };
        }
        if (request.action === "disconnect") {
          current = current.map((cap) =>
            cap.provider === request.provider
              ? capWith(cap.provider, { status: "disconnected" })
              : cap,
          );
        }
        if (request.action === "connect") {
          current = current.map((cap) =>
            cap.provider === request.provider ? readyCap(cap.provider) : cap,
          );
        }
        return Promise.resolve({ ok: true, data: { capabilities: current } });
      },
    },
  });
  const user = userEvent.setup();
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  render(<StudioSettings />);
  const accounts = await screen.findByRole("list", { name: "AI Accounts" });
  return { zeke, user, accounts };
};

const setupAnswer = (
  outcome: "done" | "failed",
  message: string | null,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
) => ({ ok: true as const, data: { setup: { outcome, message }, capabilities } });

const foundUpdate = (
  checkedVersion: string | null,
  latestVersion: string | null,
  action: StudioCliUpdate["action"],
): StudioCliUpdate => ({ checkedVersion, latestVersion, action });

function LiveCodexCard() {
  const capability = useStudioStore((s) => s.capabilities[0]);
  return (
    <StudioProviderSetupCard provider="codex" capability={capability} onAction={async () => null} />
  );
}

describe("Settings › Studio › AI Accounts", () => {
  it("lists each AI with plain status and runs Disconnect, a copied command, Connect, and Refresh", async () => {
    const { zeke, user, accounts } = await mountSettings([
      readyCap("claude-code"),
      readyCap("codex"),
      capWith("antigravity", {
        status: "signed_out",
        detail: null,
      }),
      readyCap("opencode"),
    ]);

    const rows = within(accounts).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/Claude.*Claude Code.*Connected/),
      expect.stringMatching(/ChatGPT.*Codex.*Connected/),
      expect.stringMatching(/Antigravity.*Antigravity.*Signed out/),
      expect.stringMatching(/OpenCode/),
      expect.stringMatching(/Pi/),
    ]);
    expect(rows[0]?.textContent).toContain("claude-code:default");
    expect(within(accounts).getByRole("button", { name: "Sign in with Google" })).toBeTruthy();

    await user.click(
      within(accounts).getByRole("button", { name: "Copy remove-key command for OpenCode" }),
    );
    expect(providerActions(zeke).at(-1)).toMatchObject({
      provider: "opencode",
      action: "copy_logout",
    });
    expect(await within(accounts).findByText("Copied")).toBeTruthy();

    await user.click(within(accounts).getByRole("button", { name: "Disconnect ChatGPT" }));
    expect(providerActions(zeke).at(-1)).toMatchObject({ provider: "codex", action: "disconnect" });
    const connect = await within(accounts).findByRole("button", { name: "Connect ChatGPT" });
    expect(rows[1]?.textContent).toContain("Disconnected");

    await user.click(connect);
    expect(providerActions(zeke).at(-1)).toMatchObject({ provider: "codex", action: "connect" });
    await within(accounts).findByRole("button", { name: "Disconnect ChatGPT" });

    const probes = capabilityProbes(zeke).length;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(
      capabilityProbes(zeke)
        .slice(probes)
        .map((call) => call.args[0]),
    ).toEqual([true]);

    // Window focus re-reads with a plain probe, never `recheck`.
    const beforeFocus = capabilityProbes(zeke).length;
    act(() => {
      fireEvent.focus(window);
    });
    await waitFor(() => expect(capabilityProbes(zeke).length).toBe(beforeFocus + 1));
    expect(providerActions(zeke).some((a) => a.action === "recheck")).toBe(false);
  });

  it("signs in to ChatGPT, opens its page again, and signs out only after asking", async () => {
    let caps = [capWith("codex", { status: "signed_out" })];
    let finishSignIn: (() => void) | undefined;
    let signOutFails = true;
    const zeke = stubZeke({
      studioSnapshot: snapshotWith({ capabilities: caps }),
      studioHandlers: {
        triggerStudioProviderAction: (request) => {
          if (request.action === "sign_in") {
            return new Promise((resolve) => {
              finishSignIn = () => {
                caps = [readyCap("codex")];
                resolve(setupAnswer("done", null, caps));
              };
            });
          }
          if (request.action === "sign_out") {
            if (signOutFails) {
              signOutFails = false;
              return Promise.resolve(setupAnswer("failed", "Could not delete the login.", caps));
            }
            caps = [capWith("codex", { status: "signed_out" })];
            return Promise.resolve(setupAnswer("done", null, caps));
          }
          return Promise.resolve({ ok: true, data: {} });
        },
      },
    });
    const user = userEvent.setup();
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    render(<StudioSettings />);
    const accounts = await screen.findByRole("list", { name: "AI Accounts" });
    const actionsSent = () => providerActions(zeke).map((a) => a.action);

    await user.click(within(accounts).getByRole("button", { name: "Sign in to ChatGPT" }));
    expect(accounts.textContent).toContain("Signing in…");
    await user.click(
      within(accounts).getByRole("button", { name: "Open the ChatGPT sign-in page again" }),
    );
    expect(actionsSent()).toEqual(["sign_in", "open_sign_in"]);
    await act(async () => finishSignIn?.());

    const signOut = await within(accounts).findByRole("button", { name: "Sign out of ChatGPT" });
    await user.click(signOut);
    let dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("including Terminal");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(actionsSent()).toHaveLength(2);

    // A refusal stays in the dialog with its reason; the next try closes it.
    await user.click(signOut);
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Sign out" }));
    expect(await within(dialog).findByText("Could not delete the login.")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Sign out" }));
    await within(accounts).findByRole("button", { name: "Sign in to ChatGPT" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("takes a pasted code for Claude, keeps a refused one to fix, and offers none for ChatGPT", async () => {
    const caps = [
      capWith("claude-code", { status: "signed_out" }),
      capWith("codex", { status: "signed_out" }),
    ];
    let pageMissing = true;
    const zeke = stubZeke({
      studioSnapshot: snapshotWith({ capabilities: caps }),
      studioHandlers: {
        triggerStudioProviderAction: (request) =>
          request.action === "sign_in"
            ? new Promise(() => {})
            : request.action === "open_sign_in_code" && pageMissing
              ? Promise.resolve({ ok: false, error: "invalid_state", message: "No page." })
              : Promise.resolve({
                  ok: true,
                  data:
                    request.action === "submit_sign_in_code"
                      ? { codeRefusal: request.code === "half" ? "Copy all of it." : null }
                      : {},
                }),
      },
    });
    const user = userEvent.setup();
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    render(
      <StudioProviderSetupCard
        provider="claude-code"
        capability={caps[0]}
        onAction={async () => null}
      />,
    );
    const card = screen.getByRole("region", { name: "Claude setup" });
    await user.click(within(card).getByRole("button", { name: "Sign in to Claude" }));
    // No field to paste into until the page that shows the code has opened.
    await user.click(within(card).getByRole("button", { name: "Use a code instead" }));
    expect((await within(card).findByRole("alert")).textContent).toContain("didn't open");
    expect(within(card).queryByRole("textbox")).toBeNull();
    pageMissing = false;
    await user.click(within(card).getByRole("button", { name: "Use a code instead" }));
    const field = await within(card).findByRole("textbox", { name: "Code from Claude" });
    await user.type(field, "half{Enter}");
    expect((await within(card).findByRole("alert")).textContent).toBe("Copy all of it.");
    expect(field).toHaveProperty("value", "half");
    await user.type(field, "#rest{Enter}");
    await waitFor(() => expect(field).toHaveProperty("value", ""));
    expect(within(card).queryByRole("alert")).toBeNull();
    expect(providerActions(zeke).map((a) => [a.action, a.code])).toEqual([
      ["sign_in", undefined],
      ["open_sign_in_code", undefined],
      ["open_sign_in_code", undefined],
      ["submit_sign_in_code", "half"],
      ["submit_sign_in_code", "half#rest"],
    ]);
    cleanup();

    render(
      <StudioProviderSetupCard provider="codex" capability={caps[1]} onAction={async () => null} />,
    );
    await user.click(screen.getByRole("button", { name: "Sign in to ChatGPT" }));
    expect(screen.getByRole("button", { name: "Open again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use a code instead" })).toBeNull();
  });

  it("checks for updates when asked, updates one CLI, and copies the command for another", async () => {
    let codexVersion = "0.180.0";
    const caps = () => [
      readyCap("claude-code"),
      capWith("codex", { status: "ready", version: codexVersion }),
      capWith("opencode", { status: "ready", version: "2.0.18" }),
      capWith("pi", { status: "not_installed", binaryPath: null, version: null }),
    ];
    let finishUpdate: ((ok: boolean) => void) | undefined;
    const zeke = stubZeke({
      studioSnapshot: snapshotWith({ capabilities: caps() }),
      studioHandlers: {
        getStudioCapabilities: async () => caps(),
        triggerStudioProviderAction: (request) => {
          if (request.action === "check_update") {
            const update =
              request.provider === "codex"
                ? foundUpdate("0.180.0", "0.181.0", "update")
                : request.provider === "opencode"
                  ? foundUpdate("2.0.18", "2.6.7", "copy")
                  : foundUpdate(caps()[0]?.version ?? null, null, null);
            return Promise.resolve({ ok: true, data: { update } });
          }
          if (request.action === "update") {
            return new Promise((resolve) => {
              finishUpdate = (ok) => {
                if (ok) codexVersion = "0.181.0";
                resolve({
                  ok: true,
                  data: {
                    setup: ok
                      ? { outcome: "done", message: null }
                      : { outcome: "failed", message: "The update did not finish: offline" },
                    ...(ok ? { capabilities: caps() } : {}),
                  },
                });
              };
            });
          }
          return Promise.resolve({ ok: true, data: { copiedText: "x" } });
        },
      },
    });
    const user = userEvent.setup();
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    render(<StudioSettings />);
    const accounts = await screen.findByRole("list", { name: "AI Accounts" });
    // Nothing is looked up until the person asks.
    expect(providerActions(zeke)).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("2 updates available")).toBeTruthy();
    expect(providerActions(zeke).map((a) => `${a.action}:${a.provider}`)).toEqual([
      "check_update:claude-code",
      "check_update:codex",
      "check_update:opencode",
    ]);
    expect(accounts.textContent).toContain("Couldn't check for updates");
    expect(accounts.textContent).toContain("v0.181.0 available");
    await user.click(
      within(accounts).getByRole("button", { name: "Copy update command for OpenCode" }),
    );
    expect(providerActions(zeke).at(-1)).toMatchObject({
      provider: "opencode",
      action: "copy_update",
    });

    // A failed update says why and can be tried again.
    await user.click(within(accounts).getByRole("button", { name: "Update ChatGPT" }));
    expect(accounts.textContent).toContain("Updating…");
    await act(async () => finishUpdate?.(false));
    expect((await within(accounts).findByRole("alert")).textContent).toContain("offline");
    await user.click(within(accounts).getByRole("button", { name: "Update ChatGPT" }));
    // The update is this Mac's: another workspace shows it, can cancel it, and hears its end.
    act(() => {
      studioStore.getState().actions.setScope({ ...scopeA, workspaceId: "ws-other" });
    });
    expect(within(accounts).getByRole("button", { name: "Cancel ChatGPT update" })).toBeTruthy();
    await act(async () => finishUpdate?.(true));
    await waitFor(() => expect(accounts.textContent).toContain("Up to date"));
    expect(within(accounts).queryByRole("button", { name: "Update ChatGPT" })).toBeNull();
    expect(screen.getByText("1 update available")).toBeTruthy();
  });

  it("shows each setup step on the card, keeps the finished install, and retries only the sign-in", async () => {
    let status: "not_installed" | "signed_out" = "not_installed";
    const caps = () => [capWith("codex", { status })];
    const zeke = stubZeke({
      studioSnapshot: snapshotWith({ capabilities: caps() }),
      studioHandlers: {
        triggerStudioProviderAction: async (request) => {
          if (request.action === "install") {
            status = "signed_out";
            return {
              ok: true,
              data: { setup: { outcome: "done", message: null }, capabilities: caps() },
            };
          }
          return {
            ok: true,
            data:
              request.action === "sign_in"
                ? { setup: { outcome: "failed", message: "ChatGPT sign-in timed out. Try again." } }
                : {},
          };
        },
      },
    });
    const user = userEvent.setup();
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    render(<LiveCodexCard />);
    const card = screen.getByRole("region", { name: "ChatGPT setup" });
    await user.click(within(card).getByRole("button", { name: "Set up ChatGPT" }));
    expect((await within(card).findByRole("alert")).textContent).toContain("timed out");
    const steps = () =>
      within(within(card).getByRole("list", { name: "Setup steps" }))
        .getAllByRole("listitem")
        .map((step) => step.textContent);
    expect(card.textContent).toContain("Step 2 of 2");
    expect(steps()).toEqual([
      expect.stringContaining("Codex is installed"),
      expect.stringContaining("Sign-in didn't finish"),
    ]);

    await user.click(within(card).getByRole("button", { name: "Try again" }));
    await within(card).findByRole("alert");
    expect(steps()[0]).toContain("Codex is installed");
    expect(providerActions(zeke).map((a) => a.action)).toEqual(["install", "sign_in", "sign_in"]);

    // Closing a failure only clears it: nothing runs, so nothing is cancelled.
    await user.click(within(card).getByRole("button", { name: "Close" }));
    expect(within(card).getByRole("button", { name: "Sign in to ChatGPT" })).toBeTruthy();
    expect(providerActions(zeke)).toHaveLength(3);
  });

  it("installs and signs in to Antigravity from one button, and can fail, retry, and cancel", async () => {
    let status: "not_installed" | "signed_out" | "ready" = "not_installed";
    const caps = () => [
      status === "ready" ? readyCap("antigravity") : capWith("antigravity", { status }),
    ];
    let settleStep:
      ((outcome: "done" | "cancelled" | "failed", message?: string) => void) | undefined;
    const zeke = stubZeke({
      studioSnapshot: { ...emptyStudioSnapshot(scopeA), scopeRevision: 1, capabilities: caps() },
      studioHandlers: {
        triggerStudioProviderAction: (request) =>
          request.action === "install" || request.action === "sign_in"
            ? new Promise((resolve) => {
                settleStep = (outcome, message) => {
                  if (outcome === "done") {
                    status = request.action === "install" ? "signed_out" : "ready";
                  }
                  resolve({
                    ok: true,
                    data: {
                      setup: { outcome, message: message ?? null },
                      ...(outcome === "done" ? { capabilities: caps() } : {}),
                    },
                  });
                };
              })
            : Promise.resolve({ ok: true, data: {} }),
      },
    });
    const user = userEvent.setup();
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    render(<StudioSettings />);
    const accounts = await screen.findByRole("list", { name: "AI Accounts" });
    const settle = async (...args: Parameters<NonNullable<typeof settleStep>>) => {
      await act(async () => settleStep?.(...args));
    };
    const actionsSent = () => providerActions(zeke).map((a) => a.action);

    // A failed install says why and offers the same button again.
    await user.click(within(accounts).getByRole("button", { name: "Set up Antigravity" }));
    expect(within(accounts).getByRole("status").textContent).toContain("Installing");
    await settle("failed", "Google's installer did not finish: no connection");
    expect((await within(accounts).findByRole("alert")).textContent).toContain("no connection");

    // The retry goes straight on to Google sign-in, which can be cancelled.
    await user.click(within(accounts).getByRole("button", { name: "Set up Antigravity" }));
    await settle("done");
    expect((await within(accounts).findByRole("status")).textContent).toContain("in your browser");
    await user.click(within(accounts).getByRole("button", { name: "Cancel Antigravity setup" }));
    expect(actionsSent()).toEqual(["install", "install", "sign_in", "cancel_setup"]);
    await settle("cancelled");
    expect(within(accounts).queryByRole("alert")).toBeNull();

    // Already installed now, so only the sign-in is left.
    await user.click(within(accounts).getByRole("button", { name: "Sign in with Google" }));
    await settle("done");
    await within(accounts).findByRole("button", { name: "Disconnect Antigravity" });
    expect(actionsSent().slice(4)).toEqual(["sign_in"]);
  });

  it("stops a setup step when the person switches workspace, with no error in the new one", async () => {
    let finish: (() => void) | undefined;
    const zeke = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [capWith("antigravity", { status: "not_installed" })],
      },
      studioHandlers: {
        triggerStudioProviderAction: (request) =>
          request.action === "install"
            ? new Promise((resolve) => {
                finish = () =>
                  resolve({ ok: true, data: { setup: { outcome: "done", message: null } } });
              })
            : Promise.resolve({ ok: true, data: {} }),
      },
    });
    const { actions } = studioStore.getState();
    act(() => actions.setScope(scopeA));
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    act(() => void actions.setUpProvider("antigravity"));
    await waitFor(() => expect(finish).toBeDefined());
    act(() => actions.setScope({ ...scopeA, workspaceId: "ws-other" }));
    await act(async () => finish?.());
    expect(providerActions(zeke).map((a) => a.action)).toEqual(["install", "cancel_setup"]);
    expect(studioStore.getState().providerSetup).toEqual({});
  });

  it("installs curl-installable CLIs in AI Accounts without calling sign_in", async () => {
    let caps = [
      capWith("claude-code", { status: "not_installed", binaryPath: null, version: null }),
      capWith("codex", { status: "not_installed", binaryPath: null, version: null }),
      capWith("opencode", { status: "not_installed", binaryPath: null, version: null }),
      capWith("pi", { status: "not_installed", binaryPath: null, version: null }),
    ];
    const zeke = stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: caps,
      },
      studioHandlers: {
        triggerStudioProviderAction: async (request) => {
          if (request.action === "install") {
            caps = caps.map((c) =>
              c.provider === request.provider ? capWith(c.provider, { status: "signed_out" }) : c,
            );
            return {
              ok: true,
              data: {
                setup: { outcome: "done", message: null },
                capabilities: caps,
              },
            };
          }
          return { ok: true, data: { capabilities: caps } };
        },
      },
    });

    const user = userEvent.setup();
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
    render(<StudioSettings />);
    const accounts = await screen.findByRole("list", { name: "AI Accounts" });
    expect(within(accounts).getByRole("button", { name: "Set up Claude" })).toBeTruthy();

    // Codex signs in after its install; OpenCode only installs; Pi has a command to copy.
    expect(within(accounts).getByRole("button", { name: "Set up ChatGPT" })).toBeTruthy();
    expect(within(accounts).getByRole("button", { name: "Install OpenCode" })).toBeTruthy();
    expect(
      within(accounts).getByRole("button", { name: "Copy install command for Pi" }),
    ).toBeTruthy();

    await user.click(within(accounts).getByRole("button", { name: "Install OpenCode" }));
    await within(accounts).findByRole("button", { name: "Copy setup command for OpenCode" });

    // Only `install` ran — never `sign_in`.
    expect(providerActions(zeke).map((a) => `${a.provider}:${a.action}`)).toEqual([
      "opencode:install",
    ]);
  });

  it("words OpenCode and Pi around keys and setup, never a sign-in", async () => {
    const { zeke, user, accounts } = await mountSettings([
      capWith("opencode", { status: "signed_out" }),
      readyCap("pi"),
    ]);
    const row = (name: string) =>
      within(accounts)
        .getAllByRole("listitem")
        .find((item) => item.textContent?.startsWith(name))!;

    expect(row("OpenCode").textContent).toContain("Not configured");
    await user.click(
      within(row("OpenCode")).getByRole("button", { name: "Copy setup command for OpenCode" }),
    );
    expect(providerActions(zeke).at(-1)).toMatchObject({
      provider: "opencode",
      action: "copy_login",
    });
    // `pi` has no sign-out command to copy.
    expect(
      within(row("Pi"))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Disconnect"]);
    expect(row("OpenCode").textContent).not.toMatch(/sign/i);
    cleanup();

    const ready = await mountSettings([readyCap("opencode")]);
    await ready.user.click(
      within(ready.accounts).getByRole("button", { name: "Copy remove-key command for OpenCode" }),
    );
    expect(providerActions(ready.zeke).at(-1)).toMatchObject({
      provider: "opencode",
      action: "copy_logout",
    });
  });

  it("keeps the model picker focused: no account actions, and Add AI tool opens AI Accounts", async () => {
    const openSettings = vi.fn<(section: SettingsSection) => void>();
    const caps = [readyCap("claude-code"), capWith("codex", { status: "signed_out" })];
    const user = userEvent.setup();
    render(
      <OpenSettingsContext value={openSettings}>
        <StudioModelPicker
          target={buildRunTarget(
            { provider: "codex", model: "gpt-5.4", reasoningEffort: undefined },
            "supervised",
            caps,
          )}
          capabilities={caps}
          favorites={[]}
          disabled={false}
          onSelectModel={() => undefined}
          onSelectEffort={() => undefined}
          onToggleFavorite={() => undefined}
        />
      </OpenSettingsContext>,
    );
    await user.click(screen.getByRole("button", { name: /GPT-5\.4/ }));
    const picker = await screen.findByRole("dialog");
    expect(within(picker).queryByRole("button", { name: /Disconnect|Sign out CLI/ })).toBeNull();
    expect(picker.textContent).toContain("ChatGPT: Signed out");

    await user.click(within(picker).getByRole("button", { name: "Add AI tool" }));
    expect(openSettings).toHaveBeenCalledWith("studio");
  });

  it("gates focus recheck on visibility, coveredBySettings, unmount, and in-flight probes", async () => {
    let resolveProbe: ((val: ReadonlyArray<RunnerProviderCapability>) => void) | undefined;
    let probeCount = 0;
    stubZeke({
      studioSnapshot: snapshotWith({
        capabilities: [capWith("claude-code", { status: "signed_out" })],
      }),
      studioHandlers: {
        getStudioCapabilities: () => {
          probeCount += 1;
          return new Promise((resolve) => {
            resolveProbe = resolve;
          });
        },
      },
    });

    vi.useFakeTimers();
    try {
      const { rerender, unmount } = render(<StudioPage coveredBySettings />);
      act(() => {
        studioStore.getState().actions.setScope(scopeA);
        studioStore.getState().actions.setVisible(true);
      });
      await act(async () => {
        await studioStore.getState().actions.loadSnapshot();
      });

      const baseline = probeCount;
      // 1. Covered by Settings -> focus must not probe.
      act(() => {
        fireEvent.focus(window);
      });
      expect(probeCount).toBe(baseline);

      // 2. Hidden Studio -> focus must not probe.
      act(() => {
        studioStore.getState().actions.setVisible(false);
      });
      rerender(<StudioPage coveredBySettings={false} />);
      act(() => {
        fireEvent.focus(window);
      });
      expect(probeCount).toBe(baseline);

      // 3. Visible and uncovered -> first focus starts a probe; a second focus past the
      //    4s cooldown while that probe is STILL in flight must NOT start an overlapping probe.
      act(() => {
        studioStore.getState().actions.setVisible(true);
      });
      act(() => {
        fireEvent.focus(window);
      });
      expect(probeCount).toBe(baseline + 1);
      act(() => {
        vi.advanceTimersByTime(5_000);
        fireEvent.focus(window);
      });
      expect(probeCount).toBe(baseline + 1);

      // Finish the in-flight probe, then unmount -> focus must not probe after unmount.
      await act(async () => {
        resolveProbe?.([readyCap("claude-code")]);
      });
      unmount();
      act(() => {
        vi.advanceTimersByTime(5_000);
        fireEvent.focus(window);
      });
      expect(probeCount).toBe(baseline + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a user-typed draft on starter click and bypasses onboarding when settled threads or projects exist", async () => {
    const user = userEvent.setup();
    stubZeke({
      studioSnapshot: snapshotWith({
        capabilities: [readyCap("claude-code")],
        archivedChatCount: 2,
      }),
    });
    const { unmount } = render(<StudioPage />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.loadSnapshot();
    });

    // Settled threads bypass onboarding automatically and show Studio home.
    expect(screen.queryByRole("region", { name: "Set up Studio" })).toBeNull();
    const home = await screen.findByRole("region", { name: "Studio home" });

    // Starter fills an empty composer, and another starter replaces an untouched starter prompt.
    await user.click(within(home).getByRole("button", { name: /Draft a slide deck/ }));
    expect(studioStore.getState().draftsByChat["__new__"]).toContain("slide deck");
    await user.click(within(home).getByRole("button", { name: /Build a spreadsheet/ }));
    expect(studioStore.getState().draftsByChat["__new__"]).toContain("spreadsheet");

    // Once the user types their own draft, clicking a starter preserves it!
    act(() => {
      studioStore.getState().actions.setDraft(null, "My custom quarterly notes");
    });
    await user.click(within(home).getByRole("button", { name: /Write a brief/ }));
    expect(studioStore.getState().draftsByChat["__new__"]).toBe("My custom quarterly notes");
    unmount();

    // Projects (with zero chats and zero settled threads) also bypass onboarding.
    const otherScope = { accountId: "acct-a", workspaceId: "ws-b" } as const;
    studioStore.getState().actions.setScope(otherScope);
    stubZeke({
      studioSnapshot: snapshotWith({
        scope: otherScope,
        capabilities: [readyCap("claude-code")],
        projects: [
          {
            projectId: "proj-1",
            name: "Q3 Board Prep",
            tintIndex: 0,
            instructions: "",
            createdAt: "2026-04-01T00:00:00.000Z",
            updatedAt: "2026-04-01T00:00:00.000Z",
            archivedAt: null,
          },
        ],
      }),
    });
    render(<StudioPage />);
    act(() => {
      studioStore.getState().actions.setVisible(true);
    });
    await act(async () => {
      await studioStore.getState().actions.loadSnapshot();
    });
    expect(screen.queryByRole("region", { name: "Set up Studio" })).toBeNull();
    expect(await screen.findByRole("region", { name: "Studio home" })).toBeTruthy();
  });
});
