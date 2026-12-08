// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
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
 * Link previews in the window: the cards under a message (large, with
 * thumbnails, compact, still while loading, a picture that failed, Slack's
 * own), the author's × and More's Remove previews and Show previews, the
 * line under a change that did not take, the workspace's switch off, and
 * the switch in Settings. The fake main process records the calls; a test
 * gives the view the real one would answer with.
 */

installDialogShims();

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "11111111-1111-4111-8111-111111111111";
const generalId = "22222222-2222-4222-8222-222222222222";
const ownId = "33333333-3333-4333-8333-333333333333";
const otherId = "44444444-4444-4444-8444-444444444444";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };

type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type PreviewEncoded = NonNullable<MessageEncoded["linkPreviews"]>[number];
type Role = "owner" | "admin" | "member" | "guest";

const workspacesAs = (role: Role, linkPreviews?: boolean): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [
        {
          id: engineId,
          name: "Analytical Engine",
          role,
          ...(linkPreviews === undefined ? {} : { linkPreviews }),
        },
      ],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [
      {
        id: generalId,
        name: "general",
        visibility: "public",
        isGeneral: true,
        isInChannel: true,
        isCreator: false,
        memberCount: 3,
        conversation: null,
      },
    ],
    selectedChannelId: generalId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const ledger: PreviewEncoded = {
  position: 0,
  url: "https://dailyledger.example/2026/12/annual-billing",
  state: "ready",
  source: "page",
  siteName: "The Daily Ledger",
  title: "Why more small teams are moving to annual billing",
  description: "Fewer invoices, steadier cash flow.",
  hasImage: true,
  hasIcon: true,
  imageWidth: 1200,
  imageHeight: 630,
};

const fernhill: PreviewEncoded = {
  position: 1,
  url: "https://www.fernhill.example/pricing",
  state: "ready",
  source: "page",
  title: "Fernhill · Plans and pricing",
  description: "Pick monthly or save two months.",
  hasImage: false,
  hasIcon: false,
};

const message = (
  id: string,
  sequence: number,
  text: string,
  author: { userId: string; name: string },
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => {
  const own = author.userId === adaAccount.id;
  return {
    id,
    sequence,
    position: sequence,
    author,
    isOwn: own,
    text,
    sentAt: new Date(now.getTime() - 3_600_000 + sequence * 60_000).toISOString(),
    event: null,
    thread: null,
    reply: null,
    mentions: null,
    mentionsReader: false,
    editedAt: null,
    change: 0,
    canEdit: own,
    deleted: false,
    reactions: [],
    ...extra,
  };
};

const own = (extra: Partial<MessageEncoded> = {}) =>
  message(ownId, 1, "Good read before Thursday", ada, { linkPreviews: [ledger], ...extra });
const others = (extra: Partial<MessageEncoded> = {}) =>
  message(otherId, 2, "The new page is live", grace, { linkPreviews: [fernhill], ...extra });

const messagesView = (
  messages: ReadonlyArray<MessageEncoded>,
  extra: Partial<ChannelMessages> = {},
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: generalId,
    status: "loaded",
    messages: [...messages],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: null,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
    ...extra,
  },
});

function renderPreviews(
  messages: ReadonlyArray<MessageEncoded>,
  extra: Partial<ChannelMessages> = {},
  role: Role = "member",
) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(role),
    channels,
    messages: messagesView(messages, extra),
  });
  render(<App />);
  return zeke;
}

const mainList = () => screen.findByRole("region", { name: "Messages in #general" });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;
const cardsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>("[data-link-preview]")];
const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.messageCalls.filter((call) => call.name === name).map((call) => call.arguments);
const at = [adaAccount.id, engineId, generalId];

async function openMore(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  await user.hover(row);
  await user.click(
    within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
      name: "More",
    }),
  );
  return screen.findByRole("menu");
}

const menuItems = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent);

describe("The cards under a message", () => {
  it("keeps the end of a long host in the site row, the site name giving way first", async () => {
    const spoof = "paypal.com-account-security.verify-login.evil.example";
    renderPreviews([
      own({ linkPreviews: [{ ...ledger, url: `https://${spoof}/x`, siteName: "PayPal" }] }),
    ]);
    const row = rowOf(await mainList(), "Good read");
    const [card] = cardsOf(row);
    // A narrow card: only the classes can say what gives way.
    card!.style.width = "200px";
    const host = card!.querySelector<HTMLElement>("[data-site-host]")!;
    const name = card!.querySelector<HTMLElement>("[data-site-name]")!;
    expect(host.textContent).toBe("…urity.verify-login.evil.example");
    expect(host.textContent?.endsWith("evil.example")).toBe(true);
    // Cut at its start when narrower still, never at its end.
    expect(host.className).toContain("[direction:rtl]");
    expect(host.className).toContain("overflow-hidden");
    expect(host.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
    expect(name.textContent).toBe("PayPal");
    expect(name.className).toContain("truncate");
    expect(name.className).toContain("min-w-0");
    expect(name.className).toContain("shrink-[999]");
    // Its accessible name carries the whole host.
    expect(
      within(card!).getByRole("button", { name: `PayPal · ${spoof}: ${ledger.title ?? ""}` }),
    ).toBeTruthy();
  });

  it("draws one card with an image large, its image at the card's width, its box reserved", async () => {
    renderPreviews([own()]);
    const row = rowOf(await mainList(), "Good read");
    const [card] = cardsOf(row);
    expect(card?.dataset["layout"]).toBe("large");
    const box = card!.querySelector<HTMLElement>("[data-preview-image]")!;
    // 16:9 at the card's width, at most 224 high (`previewImageHeight`),
    // whatever the page's image's own shape (1200 by 630 here).
    expect(box.className).toContain("aspect-video");
    expect(box.className).toContain("max-h-56");
    expect(box.className).toContain("w-full");
    expect(box.style.aspectRatio).toBe("");
    expect(box.querySelector("img")!.className).toContain("object-cover");
    const image = box.querySelector("img")!;
    expect(image.getAttribute("src")).toBe(
      `zeke-file://link-preview/${adaAccount.id}/${engineId}/${generalId}/${ownId}/0/image`,
    );
    expect(image.getAttribute("alt")).toBe("");
    expect(
      within(card!).getByRole("button", {
        name: "The Daily Ledger · dailyledger.example: Why more small teams are moving to annual billing",
      }),
    ).toBeTruthy();
    // The site row shows the host beside the name the page gave itself.
    expect(card!.querySelector("[data-site-label]")?.textContent).toBe(
      "The Daily Ledger·dailyledger.example",
    );
    expect(card!.querySelector("[data-site-host]")?.textContent).toBe("dailyledger.example");
  });

  it("draws two or three cards with their images as thumbnails, and a card with no image compact", async () => {
    renderPreviews([
      own({
        linkPreviews: [
          { ...fernhill, position: 0 },
          { ...ledger, position: 1 },
        ],
      }),
    ]);
    const cards = cardsOf(rowOf(await mainList(), "Good read"));
    expect(cards.map((card) => card.dataset["layout"])).toEqual(["compact", "thumbnail"]);
    expect(cards[0]!.querySelector("[data-preview-image]")).toBeNull();
    expect(cards[1]!.querySelector("[data-preview-image]")?.className).toContain("size-20");
  });

  it("draws a card with no image compact, never an empty image box", async () => {
    renderPreviews([others()]);
    const [card] = cardsOf(rowOf(await mainList(), "The new page"));
    expect(card?.dataset["layout"]).toBe("compact");
    expect(card!.querySelector("[data-preview-image]")).toBeNull();
  });

  it("shows a still skeleton while the page is read, with no spinner and nothing to read out", async () => {
    renderPreviews([
      others({
        linkPreviews: [
          {
            position: 0,
            url: fernhill.url,
            state: "loading",
            source: "page",
            hasImage: false,
            hasIcon: false,
          },
        ],
      }),
    ]);
    const row = rowOf(await mainList(), "The new page");
    const skeleton = row.querySelector<HTMLElement>("[data-link-preview-loading]")!;
    expect(skeleton.getAttribute("aria-hidden")).toBe("true");
    expect(skeleton.querySelector("[class*=animate]")).toBeNull();
    expect(within(row).queryByRole("status")).toBeNull();
  });

  it("keeps a failed image's box, says so, and asks again under a new address", async () => {
    const zeke = renderPreviews([own()]);
    const row = rowOf(await mainList(), "Good read");
    const user = userEvent.setup();
    fireEvent.error(row.querySelector("[data-preview-image] img")!);
    expect(row.textContent).toContain("Image didn't load.");
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(row.querySelector("[data-preview-image] img")?.getAttribute("src")).toMatch(
      /\/0\/image\?attempt=1$/,
    );
    expect(callsNamed(zeke, "openMessageLink")).toEqual([]);
  });

  it("says a preview is Slack's own", async () => {
    renderPreviews([others({ linkPreviews: [{ ...fernhill, source: "slack" }] })]);
    const row = rowOf(await mainList(), "The new page");
    expect(row.textContent).toContain("Preview from Slack");
  });

  it("draws the site's initial with no icon, and when the icon does not load", async () => {
    renderPreviews([own(), others()]);
    const list = await mainList();
    // No icon: the host's initial, without "www.".
    const fern = rowOf(list, "The new page");
    expect(fern.querySelector("[data-site-initial]")?.textContent).toBe("F");
    expect(fern.textContent).toContain("fernhill.example");
    const ledgerRow = rowOf(list, "Good read");
    const icon = ledgerRow.querySelector<HTMLImageElement>("img[src$='/icon']")!;
    expect(ledgerRow.querySelector("[data-site-initial]")).toBeNull();
    fireEvent.error(icon);
    expect(ledgerRow.querySelector("[data-site-initial]")?.textContent).toBe("T");
  });

  it("opens the link when the card is pressed", async () => {
    const zeke = renderPreviews([others()]);
    const row = rowOf(await mainList(), "The new page");
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: /^fernhill\.example: Fernhill/ }));
    expect(callsNamed(zeke, "openMessageLink")).toEqual([[fernhill.url]]);
  });
});

describe("The author's Remove preview", () => {
  it("offers the × only on the person's own message from Zeke", async () => {
    renderPreviews([
      own(),
      others(),
      message("55555555-5555-4555-8555-555555555555", 3, "From Slack", ada, {
        fromSlack: true,
        linkPreviews: [{ ...fernhill, source: "slack" }],
      }),
    ]);
    const list = await mainList();
    expect(
      within(rowOf(list, "Good read")).queryByRole("button", { name: "Remove preview" }),
    ).toBeTruthy();
    expect(
      within(rowOf(list, "The new page")).queryByRole("button", { name: "Remove preview" }),
    ).toBeNull();
    expect(
      within(rowOf(list, "From Slack")).queryByRole("button", { name: "Remove preview" }),
    ).toBeNull();
  });

  it("draws the card with a hairline all round, the × hidden until hover or keyboard focus", async () => {
    renderPreviews([own()]);
    const row = rowOf(await mainList(), "Good read");
    const card = row.querySelector<HTMLElement>("[data-link-preview]");
    expect(card?.className).toMatch(/(^| )border( |$)/);
    expect(card?.className).not.toMatch(/border-l/);
    const remove = within(row).getByRole("button", { name: "Remove preview" });
    // Transparent, never `display: none`, so Tab still reaches it.
    expect(remove.className).toContain("opacity-0");
    expect(remove.className).toContain("group-hover/card:opacity-100");
    expect(remove.className).toContain("focus-visible:opacity-100");
    remove.focus();
    expect(document.activeElement).toBe(remove);
  });

  it("removes the preview with the ×, and opens nothing", async () => {
    const zeke = renderPreviews([own()]);
    const row = rowOf(await mainList(), "Good read");
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: "Remove preview" }));
    expect(callsNamed(zeke, "removeLinkPreviews")).toEqual([[...at, ownId, ledger.url]]);
    expect(callsNamed(zeke, "openMessageLink")).toEqual([]);
  });

  it("offers Remove previews in More while a card shows, and Show previews once some were removed", async () => {
    const zeke = renderPreviews([
      own({
        linkPreviews: [
          { ...ledger, position: 0 },
          { ...fernhill, position: 1 },
        ],
        linkPreviewsRemoved: true,
      }),
      others(),
    ]);
    const list = await mainList();
    const user = userEvent.setup();
    let menu = await openMore(user, rowOf(list, "Good read"));
    expect(menuItems(menu)).toContain("Remove previews");
    expect(menuItems(menu)).toContain("Show previews");
    await user.click(within(menu).getByRole("menuitem", { name: "Remove previews" }));
    await waitFor(() =>
      // One call: the main process orders the links.
      expect(callsNamed(zeke, "removeLinkPreviews")).toEqual([
        [...at, ownId, `${ledger.url} ${fernhill.url}`],
      ]),
    );
    menu = await openMore(user, rowOf(list, "Good read"));
    await user.click(within(menu).getByRole("menuitem", { name: "Show previews" }));
    expect(callsNamed(zeke, "showLinkPreviews")).toEqual([[...at, ownId]]);
    await user.keyboard("{Escape}");
    menu = await openMore(user, rowOf(list, "The new page"));
    expect(menuItems(menu)).not.toContain("Remove previews");
    expect(menuItems(menu)).not.toContain("Show previews");
  });

  it("keeps Show previews off while a change is on its way", async () => {
    renderPreviews([own({ linkPreviews: [], linkPreviewsRemoved: true })], {
      linkPreviewChanges: [{ messageId: ownId, action: "show", status: "out" }],
    });
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(await mainList(), "Good read"));
    expect(
      within(menu).getByRole("menuitem", { name: "Show previews" }).getAttribute("aria-disabled"),
    ).toBe("true");
    expect(menuItems(menu)).not.toContain("Remove previews");
  });

  it("says a change did not take, with Try again and Dismiss", async () => {
    const zeke = renderPreviews([own()], {
      linkPreviewChanges: [
        { messageId: ownId, action: "remove", status: "failed", problem: "offline" },
      ],
    });
    const row = rowOf(await mainList(), "Good read");
    expect(row.textContent).toContain("Preview not removed. You are offline.");
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { name: "Try again" }));
    expect(callsNamed(zeke, "retryLinkPreviewChange")).toEqual([[...at, ownId]]);
    await user.click(within(row).getByRole("button", { name: "Dismiss" }));
    expect(callsNamed(zeke, "dismissLinkPreviewFailure")).toEqual([[...at, ownId]]);
  });
});

const renderSettings = (role: Role, linkPreviews?: boolean) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(role, linkPreviews),
    channels,
    messages: messagesView([]),
  });
  render(<App />);
  return zeke;
};
const sections = () => screen.getByRole("navigation", { name: "Settings sections" });

describe("Show link previews in Settings", () => {
  for (const role of ["owner", "admin"] as const) {
    it(`offers the switch to an ${role}, and turns it off`, async () => {
      const zeke = renderSettings(role);
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
      act(() => zeke.pushOpenSettings("general"));
      const user = userEvent.setup();
      await user.click(await within(sections()).findByRole("button", { name: "Messages" }));
      const page = await screen.findByRole("main", { name: "Messages" });
      const toggle = within(page).getByRole("switch", { name: "Show link previews" });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      await user.click(toggle);
      expect(
        zeke.workspaceCalls.filter((call) => call.name === "setWorkspaceLinkPreviews"),
      ).toEqual([
        { name: "setWorkspaceLinkPreviews", arguments: [adaAccount.id, engineId, "false"] },
      ]);
    });
  }

  it("shows the switch off when the workspace has it off", async () => {
    const zeke = renderSettings("owner", false);
    await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
    act(() => zeke.pushOpenSettings("messages"));
    const page = await screen.findByRole("main", { name: "Messages" });
    expect(
      within(page).getByRole("switch", { name: "Show link previews" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  for (const role of ["member", "guest"] as const) {
    it(`lists no Messages section for a ${role}`, async () => {
      const zeke = renderSettings(role);
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
      act(() => zeke.pushOpenSettings("general"));
      await screen.findByRole("main", { name: "General" });
      expect(within(sections()).queryByRole("button", { name: "Messages" })).toBeNull();
    });
  }
});
