// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { SlackViewEncoded, WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { Badge } from "../src/renderer/components/ui/badge.tsx";
import { heldHeading, heldLine, isNameClash } from "../src/renderer/lib/slackAutoSync.ts";
import {
  adaAccount,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Settings › Slack's connected layout (J9.1a): the bar of workspace
 * actions for an owner or admin, the workspace's card beside "Your Slack
 * account", the status pills, Zeke Sync's Approve card, and the
 * workspace's switches as cards paired side by side. Every card has a 1px
 * hairline all round, never a coloured stripe on one side.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "00000000-0000-4000-8000-000000000001";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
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

type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
type ConnectedWorkspace = NonNullable<NonNullable<SlackWorkspace["connection"]>["workspace"]>;
type OwnAccount = NonNullable<SlackWorkspace["connection"]>["account"];

const connectedView = (
  options: {
    readonly workspace?: Partial<ConnectedWorkspace>;
    readonly account?: OwnAccount;
    readonly view?: Partial<SlackWorkspace>;
  } = {},
): SlackViewEncoded => ({
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        teamName: "Example Team",
        status: "connected",
        connectedByName: "Grace",
        connectedAt: `${new Date().getFullYear()}-12-02T10:00:00.000Z`,
        disconnectedBy: null,
        ...options.workspace,
      },
      account:
        options.account === undefined
          ? { status: "connected", revokedReason: null, connectedAt: "2026-12-02T10:00:00.000Z" }
          : options.account,
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "workspace",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    disconnectAccountRemoveCopies: false,
    autoSync: null,
    switchingAutoSync: false,
    autoSyncSwitchFailure: null,
    switchingDmPolicy: false,
    dmPolicyFailure: null,
    switchingDmSync: false,
    dmSyncFailure: null,
    switchingSharedChannels: false,
    sharedChannelsFailure: null,
    people: null,
    channels: null,
    ...options.view,
  },
  notice: null,
});

/** Opens Settings from the account menu, then its Slack section; resolves to the page. */
async function openSlack(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Account menu" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Settings/ }));
  const sections = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(sections).getByRole("list", { name: "Workspace settings" });
  await user.click(within(group).getByRole("button", { name: "Slack" }));
  return screen.findByRole("main", { name: "Slack" });
}

const renderSlack = async (role: WorkspaceRole, slack: SlackViewEncoded) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(role),
    slack,
  });
  const user = userEvent.setup();
  render(<App />);
  const page = await openSlack(user);
  return { zeke, user, page };
};

/** A card's hairline: a rounded 1px border all round, never a stripe on one side. */
const expectHairlineCard = (element: HTMLElement) => {
  expect(element.className).toContain("rounded-[10px]");
  expect(element.className).toMatch(/(^|\s)border(\s|$)/);
  expect(element.className).not.toMatch(/border-l-|border-s-/);
};

/** The element `found`, failing the test when there is none. */
const must = (found: HTMLElement | null): HTMLElement => {
  if (found === null) throw new Error("Not found");
  return found;
};

const pillIn = (element: HTMLElement, words: string) =>
  must(within(element).getByText(words).closest<HTMLElement>("[data-slot=badge]"));

describe("Settings › Slack, connected", () => {
  it("gives an owner a bar with Refresh from Slack and a ⋯ menu that only disconnects", async () => {
    const { zeke, user, page } = await renderSlack("owner", connectedView());
    const refresh = within(page).getByRole("button", { name: "Refresh from Slack" });
    const bar = must(refresh.closest<HTMLElement>("[data-slack-actions]"));
    expect(within(bar).getByRole("button", { name: "More Slack actions" })).toBeTruthy();
    await user.click(refresh);
    expect(zeke.slackCalls).toContainEqual({
      name: "refreshSlackPeople",
      arguments: [adaAccount.id, engineId],
    });
    await user.click(within(page).getByRole("button", { name: "More Slack actions" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Disconnect Slack…"]);
  });

  it("keeps Refresh from Slack focused and off while a refresh or disconnect is out", async () => {
    const { zeke, user, page } = await renderSlack(
      "admin",
      connectedView({ view: { refreshing: true } }),
    );
    const refresh = within(page).getByRole("button", { name: "Refresh from Slack" });
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    expect(refresh.hasAttribute("disabled")).toBe(false);
    await user.click(refresh);
    expect(document.activeElement).toBe(refresh);
    expect(zeke.slackCalls.some((call) => call.name === "refreshSlackPeople")).toBe(false);

    cleanup();
    const disconnecting = await renderSlack(
      "admin",
      connectedView({ view: { disconnecting: true } }),
    );
    const refreshDisconnecting = within(disconnecting.page).getByRole("button", {
      name: "Refresh from Slack",
    });
    expect(refreshDisconnecting.getAttribute("aria-disabled")).toBe("true");
    await disconnecting.user.click(refreshDisconnecting);
    expect(disconnecting.zeke.slackCalls.some((call) => call.name === "refreshSlackPeople")).toBe(
      false,
    );
  });

  it("gives a member no bar of workspace actions", async () => {
    const { page } = await renderSlack("member", connectedView());
    expect(within(page).queryByRole("button", { name: "Refresh from Slack" })).toBeNull();
    expect(within(page).queryByRole("button", { name: "More Slack actions" })).toBeNull();
    expect(page.querySelector("[data-slack-actions]")).toBeNull();
  });

  it("sets the workspace's card beside Your Slack account, each with its Connected pill", async () => {
    const { page } = await renderSlack("owner", connectedView());
    const workspaceCard = within(page).getByRole("region", { name: "Example Team on Slack" });
    const ownCard = within(page).getByRole("region", { name: "Your Slack account" });
    expect(workspaceCard.parentElement).toBe(ownCard.parentElement);
    expect(workspaceCard.parentElement?.className).toContain("@[640px]:grid-cols-2");
    expect(workspaceCard.parentElement?.parentElement?.className).toContain("@container");
    expectHairlineCard(workspaceCard);
    expectHairlineCard(ownCard);
    expect(workspaceCard.textContent).toContain("Connected on 2 December by Grace.");
    expect(pillIn(workspaceCard, "Connected").getAttribute("data-variant")).toBe("connected");
    expect(pillIn(ownCard, "Connected").getAttribute("data-variant")).toBe("connected");
    expect(within(ownCard).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    // Nothing of Zeke Sync while it is not approved.
    expect(workspaceCard.textContent).not.toContain("Zeke Sync");
  });

  it("sums up Zeke Sync and auto-sync in the workspace's card, hiding auto-sync from guests", async () => {
    const { page } = await renderSlack(
      "owner",
      connectedView({
        workspace: {
          bot: { state: "ready", approvedByName: "Grace" },
          autoSync: { on: true, canChange: true },
        },
      }),
    );
    const workspaceCard = within(page).getByRole("region", { name: "Example Team on Slack" });
    expect(workspaceCard.textContent).toContain(
      "Zeke Sync approved · New Slack channels link automatically",
    );

    cleanup();
    const guest = await renderSlack(
      "guest",
      connectedView({
        workspace: {
          bot: { state: "ready", approvedByName: "Grace" },
          autoSync: { on: true },
        },
      }),
    );
    const guestCard = within(guest.page).getByRole("region", { name: "Example Team on Slack" });
    expect(guestCard.textContent).toContain("Zeke Sync approved");
    expect(guestCard.textContent).not.toContain("New Slack channels link automatically");
  });

  it("says one's own account needs connecting again in a red pill, with Connect again", async () => {
    const { page } = await renderSlack(
      "member",
      connectedView({
        account: {
          status: "revoked",
          revokedReason: "slack",
          connectedAt: "2026-12-02T10:00:00.000Z",
        },
      }),
    );
    const ownCard = within(page).getByRole("region", { name: "Your Slack account" });
    expect(pillIn(ownCard, "Needs connecting again").getAttribute("data-variant")).toBe("danger");
    expect(within(ownCard).getByRole("button", { name: "Connect again" })).toBeTruthy();
    expect(within(ownCard).getByRole("button", { name: "Have a code?" })).toBeTruthy();
    // The recovery sits in an error-toned hairline box: no stripe, a red dot
    // beside its title, why in words, Connect again and Have a code? inside.
    const recovery = within(ownCard).getByRole("group", {
      name: "Connect your Slack account again",
    });
    expect(recovery.getAttribute("data-recovery")).toBe("error");
    expect(recovery.className).toContain("rounded-[10px]");
    expect(recovery.className).toContain("border-destructive/20");
    expect(recovery.className).toContain("bg-pill-danger");
    expect(recovery.className).not.toMatch(/border-l-/);
    expect(recovery.querySelector("h3 [data-slot=status-dot]")?.getAttribute("data-variant")).toBe(
      "attention",
    );
    expect(recovery.textContent).toContain("Slack disconnected your account.");
    expect(within(recovery).getByRole("button", { name: "Connect again" })).toBeTruthy();
    expect(within(recovery).getByRole("button", { name: "Have a code?" })).toBeTruthy();
  });

  it("keeps a connected or never-connected account out of a recovery box", async () => {
    const { page } = await renderSlack("member", connectedView({ account: null }));
    const ownCard = within(page).getByRole("region", { name: "Your Slack account" });
    expect(ownCard.querySelector("[data-recovery]")).toBeNull();
    expect(within(ownCard).getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(within(ownCard).getByRole("button", { name: "Have a code?" })).toBeTruthy();
  });

  it("draws Zeke Sync's Approve card as a hairline card, naming the bot Zeke Sync", async () => {
    const { page } = await renderSlack(
      "admin",
      connectedView({
        workspace: { bot: { state: "ready", approvedByName: "Grace" }, canApproveBot: true },
      }),
    );
    const card = within(page).getByRole("region", { name: "Zeke Sync" });
    expectHairlineCard(card);
    expect(within(card).getByRole("heading").textContent).toBe("Zeke Sync");
    expect(pillIn(card, "Approved").getAttribute("data-variant")).toBe("connected");
  });

  it("pairs the workspace's switches as cards, New Slack channels after them", async () => {
    const { page } = await renderSlack(
      "owner",
      connectedView({
        workspace: {
          sharedChannels: { enabled: false, hasScopes: true, canChange: true },
          dmSync: { allowed: true, canChange: true },
          autoSync: { on: true, canChange: true },
        },
      }),
    );
    const shared = within(page).getByRole("region", { name: "Shared channels (Slack Connect)" });
    const dms = within(page).getByRole("region", { name: "Allow direct message sync" });
    const auto = within(page).getByRole("region", { name: "New Slack channels" });
    const grid = shared.parentElement;
    expect(grid?.className).toContain("@[640px]:grid-cols-2");
    expect(grid?.parentElement?.className).toContain("@container");
    expect([...(grid?.children ?? [])]).toEqual([shared, dms, auto]);
    for (const card of [shared, dms, auto]) {
      expectHairlineCard(card);
    }
    expect(within(dms).getByRole("switch", { name: "Allow direct message sync" })).toBeTruthy();
    expect(dms.textContent).toContain(
      "Each member opts in separately; admins never read others' DMs.",
    );
  });

  it("shows a member only New Slack channels, off-limits, alone across the row", async () => {
    const { page } = await renderSlack(
      "member",
      connectedView({
        workspace: { dmSync: { allowed: true }, autoSync: { on: false } },
      }),
    );
    expect(
      within(page).queryByRole("region", { name: "Shared channels (Slack Connect)" }),
    ).toBeNull();
    expect(within(page).queryByRole("region", { name: "Allow direct message sync" })).toBeNull();
    const auto = within(page).getByRole("region", { name: "New Slack channels" });
    expect(auto.parentElement?.children).toHaveLength(1);
    expect(
      within(auto)
        .getByRole("switch", { name: "Link new Slack channels automatically" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
  });
});

describe("Badge's status pills", () => {
  it.each([
    ["connected", "bg-pill-connected", "text-pill-connected-foreground"],
    ["external", "bg-pill-external", "text-pill-external-foreground"],
    ["danger", "bg-pill-danger", "text-pill-danger-foreground"],
  ] as const)("draws %s with its own tint and ink", (variant, background, ink) => {
    render(<Badge variant={variant}>Words</Badge>);
    const pill = screen.getByText("Words");
    expect(pill.getAttribute("data-variant")).toBe(variant);
    expect(pill.className).toContain(background);
    expect(pill.className).toContain(ink);
  });
});

describe("held auto-sync heading and subline", () => {
  const clash = {
    autoSync: {
      state: "held" as const,
      reason: "name-taken" as const,
      name: "roadmap",
      at: "2026-12-02T10:00:00.000Z",
      canLink: true as const,
    },
  };
  const unusable = {
    autoSync: {
      state: "held" as const,
      reason: "name-unusable" as const,
      name: "",
      at: "2026-12-02T10:00:00.000Z",
    },
  };

  it("matches heading and explanatory line for name clashes and unusable names", () => {
    expect(isNameClash(clash)).toBe(true);
    expect(isNameClash(unusable)).toBe(false);

    expect(heldHeading([clash])).toBe("1 new Slack channel held for name clash");
    expect(heldLine([clash])).toBe(
      "A channel in Zeke already has its name, so it waits until you choose.",
    );

    expect(heldHeading([clash, clash])).toBe("2 new Slack channels held for name clashes");
    expect(heldLine([clash, clash])).toBe(
      "Channels in Zeke already have their names, so they wait until you choose.",
    );

    expect(heldHeading([unusable])).toBe("1 new Slack channel waiting for you");
    expect(heldLine([unusable])).toBe(
      "This new Slack channel waits until you choose how to bring it into Zeke.",
    );

    expect(heldHeading([clash, unusable])).toBe("2 new Slack channels waiting for you");
    expect(heldLine([clash, unusable])).toBe(
      "These new Slack channels wait until you choose how to bring them into Zeke.",
    );
  });
});
