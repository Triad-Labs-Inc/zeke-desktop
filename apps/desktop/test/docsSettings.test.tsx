// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspaceRole } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocsAnswer, WorkspacePublicDocLinksEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  publicLinkCountWords,
  turnedOnWords,
  turnOffAllWords,
} from "../src/renderer/lib/publicDocLinks.ts";
import { sectionAfterSwitch } from "../src/renderer/lib/settingsSections.ts";
import { engineDocs, engineId, oneAccount, workspacesAs } from "./docsFixtures.tsx";
import { fakeDoc, fakePublicLink } from "./fakeDocs.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/*
 * Settings › Docs (board A9): the workspace's "Allow public links" switch
 * and every doc with a public link on, for owners and admins. The fake
 * main process keeps the links (`fakeDocs.ts`) and records each call.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// This year's, so the row writes no year whenever the tests run.
const thisYear = new Date().getFullYear();
const pricing = fakePublicLink("d-pricing", "Pricing page copy", {
  enabledByName: "Priya Raman",
  enabledAt: `${thisYear}-12-04T12:00:00.000Z`,
});
const board = fakePublicLink("d-board", "January board update", {
  enabledByName: "Maya Chen",
  enabledAt: `${thisYear}-12-10T12:00:00.000Z`,
});

const linksOf = (
  links: WorkspacePublicDocLinksEncoded["links"],
  enabled = true,
): WorkspacePublicDocLinksEncoded => ({ _tag: "WorkspacePublicDocLinks", enabled, links });

const renderAs = (role: WorkspaceRole, publicLinks = linksOf([board, pricing])) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    docs: engineDocs([]),
    publicLinks,
  });
  render(<App />);
  return zeke;
};

const openDocsSettings = async (zeke: ReturnType<typeof stubZeke>) => {
  await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
  act(() => zeke.pushOpenSettings("docs"));
  return screen.findByRole("main", { name: "Docs" });
};

const isDisabled = (element: HTMLElement) =>
  element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";

const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name).map((call) => call.args);

const sectionRowNames = () =>
  within(screen.getByRole("navigation", { name: "Settings sections" }))
    .getAllByRole("list")
    .flatMap((list) => within(list).getAllByRole("button"))
    .map((each) => each.textContent);

describe("Settings › Docs is listed", () => {
  for (const role of ["owner", "admin"] as const) {
    it(`for an ${role}, after Emoji`, async () => {
      const zeke = renderAs(role);
      await openDocsSettings(zeke);
      expect(sectionRowNames().slice(-2)).toEqual(["Emoji", "Docs"]);
    });
  }

  for (const role of ["member", "guest"] as const) {
    it(`never for a ${role}`, async () => {
      const zeke = renderAs(role);
      await screen.findByRole("heading", { level: 2, name: "Analytical Engine" });
      act(() => zeke.pushOpenSettings("general"));
      await screen.findByRole("main", { name: "General" });
      expect(sectionRowNames()).not.toContain("Docs");
    });
  }

  it("moves away from Docs when Settings' switcher goes to a workspace where it is not listed", () => {
    expect(sectionAfterSwitch("docs", "admin")).toBe("docs");
    expect(sectionAfterSwitch("docs", "member")).toBe("slack");
    expect(sectionAfterSwitch("docs", "guest")).toBe("slack");
  });
});

describe("Settings › Docs", () => {
  it("lists each doc with a link, who turned it on and when, and turns one off", async () => {
    const zeke = renderAs("owner");
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    const list = await within(page).findByRole("list", { name: "Public links" });
    expect(within(page).getByText("Sharing")).toBeTruthy();
    expect(
      within(page).getByText(
        "Anyone who can edit a doc can turn on a link that anyone can read, without signing in.",
      ),
    ).toBeTruthy();
    const toggle = within(page).getByRole("switch", { name: "Allow public links" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(within(page).getByText("2 docs can be read by anyone with the link")).toBeTruthy();
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((each) => each.textContent)).toEqual([
      "January board updateTurned on by Maya Chen · 10 DecTurn off",
      "Pricing page copyTurned on by Priya Raman · 4 DecTurn off",
    ]);
    // A doc the owner cannot open shows its title only: never its text or address.
    expect(page.textContent).not.toContain("https://");
    expect(callsNamed(zeke, "listWorkspacePublicDocLinks")).toContainEqual([
      adaAccount.id,
      engineId,
    ]);

    await user.click(
      within(list).getByRole("button", {
        name: "Turn off public link for January board update",
      }),
    );
    await waitFor(() =>
      expect(callsNamed(zeke, "revokeWorkspacePublicDocLink")).toEqual([
        [adaAccount.id, engineId, "d-board"],
      ]),
    );
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(1));
    expect(within(page).getByText("1 doc can be read by anyone with the link")).toBeTruthy();
    expect(within(page).queryByText("January board update")).toBeNull();
  });

  it("asks before turning public links off while any is on, and Cancel keeps them", async () => {
    const zeke = renderAs("admin");
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    const list = await within(page).findByRole("list", { name: "Public links" });
    await user.click(within(page).getByRole("switch", { name: "Allow public links" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off public links?" });
    expect(dialog.textContent).toContain(
      "This turns off 2 active public links right away. Anyone with those addresses will see a 404 page, and turning public links back on later will not bring those addresses back.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([]);
    expect(
      within(page).getByRole("switch", { name: "Allow public links" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  });

  it("says one link in the singular when asking", async () => {
    const zeke = renderAs("admin", linksOf([pricing]));
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    await within(page).findByRole("list", { name: "Public links" });
    await user.click(within(page).getByRole("switch", { name: "Allow public links" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off public links?" });
    expect(dialog.textContent).toContain("This turns off 1 active public link right away.");
  });

  it("turns public links off for the workspace once confirmed, emptying the list", async () => {
    const zeke = renderAs("admin");
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    await within(page).findByRole("list", { name: "Public links" });
    await user.click(within(page).getByRole("switch", { name: "Allow public links" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off public links?" });
    expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Turn off public links" }));
    await waitFor(() =>
      expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([
        [adaAccount.id, engineId, false],
      ]),
    );
    expect(
      await within(page).findByText("Public links are turned off for this workspace."),
    ).toBeTruthy();
    expect(within(page).queryByRole("list", { name: "Public links" })).toBeNull();
    expect(within(page).queryByText(/can be read by anyone/)).toBeNull();
    expect(
      within(page).getByRole("switch", { name: "Allow public links" }).getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("turns public links off at once when no doc has one, and on again at once", async () => {
    const zeke = renderAs("owner", linksOf([]));
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    await within(page).findByText("No docs have a public link.");
    const toggle = within(page).getByRole("switch", { name: "Allow public links" });
    await user.click(toggle);
    await waitFor(() =>
      expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([
        [adaAccount.id, engineId, false],
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    await waitFor(() =>
      expect(
        toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true",
      ).toBe(false),
    );
    await user.click(toggle);
    await waitFor(() =>
      expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([
        [adaAccount.id, engineId, false],
        [adaAccount.id, engineId, true],
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("says when no doc has a link", async () => {
    const zeke = renderAs("owner", linksOf([]));
    const page = await openDocsSettings(zeke);
    expect(await within(page).findByText("No docs have a public link.")).toBeTruthy();
    expect(within(page).queryByText(/can be read by anyone/)).toBeNull();
  });

  it("says plainly when the links could not be read", async () => {
    const zeke = renderAs("owner");
    zeke.failPublicDocLinks("Zeke could not load the public links.");
    const page = await openDocsSettings(zeke);
    expect((await within(page).findByRole("alert")).textContent).toBe(
      "Zeke could not load the public links.",
    );
  });

  it("waits for the first read before the switch can change, then asks before turning links off", async () => {
    const zeke = renderAs("admin");
    const firstRead = Promise.withResolvers<DocsAnswer<WorkspacePublicDocLinksEncoded>>();
    vi.spyOn(window.zeke, "listWorkspacePublicDocLinks").mockImplementationOnce(
      () => firstRead.promise,
    );
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    const toggle = within(page).getByRole("switch", { name: "Allow public links" });
    expect(isDisabled(toggle)).toBe(true);
    await user.click(toggle);
    expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await act(async () => firstRead.resolve({ status: "done", value: linksOf([board, pricing]) }));
    await within(page).findByRole("list", { name: "Public links" });
    expect(isDisabled(toggle)).toBe(false);
    await user.click(toggle);
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off public links?" });
    expect(dialog.textContent).toContain("This turns off 2 active public links right away.");
    expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([]);
  });

  it("still asks before turning links off when the first read failed, without a count", async () => {
    const zeke = renderAs("admin");
    zeke.failPublicDocLinks("Zeke could not load the public links.");
    const user = userEvent.setup();
    const page = await openDocsSettings(zeke);
    await within(page).findByRole("alert");
    await user.click(within(page).getByRole("switch", { name: "Allow public links" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Turn off public links?" });
    expect(dialog.textContent).toContain(
      "This turns off any active public links right away. Anyone with those addresses will see a 404 page, and turning public links back on later will not bring those addresses back.",
    );
    expect(callsNamed(zeke, "setWorkspacePublicDocLinks")).toEqual([]);
  });

  it("keeps the last list and says so when a later read fails", async () => {
    const zeke = renderAs("owner");
    const page = await openDocsSettings(zeke);
    const list = await within(page).findByRole("list", { name: "Public links" });
    zeke.failPublicDocLinks("Zeke could not load the public links.");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect((await within(page).findByRole("alert")).textContent).toBe(
      "Zeke could not load the public links.",
    );
    expect(within(page).getAllByRole("alert")).toHaveLength(1);
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  });

  it("reads the list again every 15 seconds, showing a link another member turned on", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const zeke = renderAs("owner", linksOf([pricing]));
      const page = await openDocsSettings(zeke);
      const list = await within(page).findByRole("list", { name: "Public links" });
      zeke.setPublicDocLinks(linksOf([board, pricing]));
      await act(async () => {
        vi.advanceTimersByTime(14_999);
      });
      expect(within(list).getAllByRole("listitem")).toHaveLength(1);
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(await within(list).findByText("January board update")).toBeTruthy();
      expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the list again when the docs list's public links change", async () => {
    const zeke = renderAs("owner", linksOf([]));
    const page = await openDocsSettings(zeke);
    await within(page).findByText("No docs have a public link.");
    zeke.setPublicDocLinks(linksOf([pricing]));
    act(() =>
      zeke.pushDocs(
        engineDocs([fakeDoc("d-pricing", "Pricing page copy", { hasPublicLink: true })]),
      ),
    );
    expect(await within(page).findByText("Pricing page copy")).toBeTruthy();
    expect(within(page).getByText("1 doc can be read by anyone with the link")).toBeTruthy();
  });

  it("shows no controls once the person is no longer an owner or admin", async () => {
    const zeke = renderAs("admin");
    const page = await openDocsSettings(zeke);
    await within(page).findByRole("list", { name: "Public links" });
    act(() => zeke.pushWorkspaces(workspacesAs("member")));
    expect(
      await within(page).findByText("Only owners and admins can change these settings."),
    ).toBeTruthy();
    expect(within(page).queryByRole("switch")).toBeNull();
    expect(within(page).queryByRole("list", { name: "Public links" })).toBeNull();
  });
});

describe("Settings › Docs' words", () => {
  it("say who turned a link on and when, with the year only when it is not this year's", () => {
    const now = new Date("2026-12-12T12:00:00.000Z");
    expect(turnedOnWords("Maya Chen", "2026-12-10T12:00:00.000Z", now)).toBe(
      "Turned on by Maya Chen · 10 Dec",
    );
    expect(turnedOnWords("Jonah Park", "2025-11-28T12:00:00.000Z", now)).toBe(
      "Turned on by Jonah Park · 28 Nov 2025",
    );
    expect(publicLinkCountWords(1)).toBe("1 doc can be read by anyone with the link");
    expect(publicLinkCountWords(3)).toBe("3 docs can be read by anyone with the link");
    expect(turnOffAllWords(null)).toMatch(/^This turns off any active public links right away\./);
  });
});
