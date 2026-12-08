// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  HealthReportEncoded,
  MessagesViewEncoded,
  UpdatesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { UpdatesSettings } from "../src/renderer/components/updates-settings.tsx";
import { useHealthReport } from "../src/renderer/lib/useHealthReport.ts";
import { useReleaseNotes } from "../src/renderer/lib/useReleaseNotes.ts";
import { useUpdates } from "../src/renderer/lib/useUpdates.ts";
import {
  adaAccount,
  adaInEngine,
  emptyChannels,
  emptyMessages,
  emptyView,
  idleUpdates,
  installDialogShims,
  report,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const signedIn = { ...emptyView, accounts: [adaAccount] };

const checking: UpdatesViewEncoded = { ...idleUpdates, status: "checking" };
const available: UpdatesViewEncoded = {
  ...idleUpdates,
  status: "available",
  newVersion: "0.2.0",
  automaticDownloads: false,
};
const downloading: UpdatesViewEncoded = {
  ...idleUpdates,
  status: "downloading",
  newVersion: "0.2.0",
  download: { receivedBytes: 61_700_000, totalBytes: 98_000_000 },
};
const ready: UpdatesViewEncoded = { ...idleUpdates, status: "ready", newVersion: "0.2.0" };
const restarting: UpdatesViewEncoded = { ...ready, status: "restarting" };
const stopped: UpdatesViewEncoded = {
  ...idleUpdates,
  status: "stopped",
  notice: "Zeke could not install the update. Quit Zeke and open it again to try once more.",
};
const unavailable: UpdatesViewEncoded = { ...idleUpdates, status: "unavailable" };
const checkFailed: UpdatesViewEncoded = { ...idleUpdates, problem: "check" };
const downloadFailed: UpdatesViewEncoded = { ...idleUpdates, problem: "download" };

/**
 * Opens Settings at Updates, as the Mac menu's Check for Updates… does, and
 * resolves to the page once the section has drawn. The page's frame shows
 * at once, but the section draws nothing until the window's first
 * `getUpdates` answers, which can land after the page is found, so wait for
 * the Check now row, which every state shows.
 */
async function openUpdates(zeke: ReturnType<typeof stubZeke>) {
  render(<App />);
  act(() => zeke.pushOpenSettings("updates"));
  const page = await screen.findByRole("main", { name: "Updates" });
  await within(page).findByRole("button", { name: /^(Check now|Try again)$/ });
  return page;
}

/** The status card, by its title. */
const card = (page: HTMLElement, title: string) =>
  within(page).getByRole("region", { name: title });

/** The one Check now (or Try again) button. */
const checkButton = (page: HTMLElement) =>
  within(page).getByRole("button", { name: /^(Check now|Try again)$/ });

describe("Settings › Updates' card", () => {
  it("claims nothing before the feed has answered, then says Zeke is up to date", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    const page = await openUpdates(zeke);
    expect(card(page, "Zeke has not checked for updates yet").textContent).toContain(
      "You have 0.1.0.",
    );
    expect(within(page).queryByRole("region", { name: "Zeke is up to date" })).toBeNull();
    expect(within(page).getByText("Not checked yet")).toBeTruthy();

    act(() =>
      zeke.pushUpdates({ ...idleUpdates, lastCheckedAt: Date.now() - 2.5 * 60 * 60 * 1000 }),
    );
    const upToDate = await within(page).findByRole("region", { name: "Zeke is up to date" });
    expect(upToDate.textContent).toContain("0.1.0 is the newest version.");
    expect(within(page).getByText("Last checked 2 hours ago")).toBeTruthy();
  });

  it("keeps the card and its lines in one live region that stays, the bytes left quiet", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine, updates: checking });
    const page = await openUpdates(zeke);
    const live = card(page, "Checking for updates…").closest("[aria-live]");
    expect(live?.getAttribute("aria-live")).toBe("polite");

    act(() => zeke.pushUpdates(downloading));
    const downloadingCard = await within(page).findByRole("region", {
      name: "Downloading Zeke 0.2.0…",
    });
    // The same live region, still mounted.
    expect(downloadingCard.closest("[aria-live='polite']")).toBe(live);
    expect(
      within(downloadingCard)
        .getByText(/62 of 98 MB/)
        .getAttribute("aria-live"),
    ).toBe("off");

    act(() => zeke.pushUpdates({ ...ready, notice: "Zeke could not confirm the update." }));
    const notice = await within(page).findByText("Zeke could not confirm the update.");
    expect(notice.closest("[aria-live='polite']")).toBe(live);
  });

  it("says it is checking, with Check now disabled", async () => {
    const page = await openUpdates(
      stubZeke({ view: signedIn, workspaces: adaInEngine, updates: checking }),
    );
    expect(card(page, "Checking for updates…").textContent).toContain("You have 0.1.0.");
    expect(checkButton(page).hasAttribute("disabled")).toBe(true);
  });

  it("shows a download's progress in whole megabytes, with a named bar", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: { ...downloading, download: { receivedBytes: 0, totalBytes: null } },
    });
    const page = await openUpdates(zeke);
    const region = card(page, "Downloading Zeke 0.2.0…");
    expect(region.textContent).toContain("You can keep working.");
    expect(region.textContent).not.toContain("MB");
    // No bar until the size is known.
    expect(within(region).queryByRole("progressbar")).toBeNull();
    expect(checkButton(page).hasAttribute("disabled")).toBe(true);

    act(() => zeke.pushUpdates(downloading));
    await waitFor(() => expect(region.textContent).toContain("62 of 98 MB. You can keep working."));
    const bar = within(region).getByRole("progressbar", { name: "Downloading Zeke 0.2.0" });
    expect(bar.getAttribute("aria-valuenow")).toBe("61700000");
    expect(bar.getAttribute("aria-valuemax")).toBe("98000000");
    expect(bar.getAttribute("aria-valuetext")).toBe("62 of 98 MB");
  });

  it("offers to download the version available, and Check now stays", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: available,
      answerUpdates: { downloadUpdate: { ...checking, newVersion: "0.2.0" } },
    });
    const user = userEvent.setup();
    const page = await openUpdates(zeke);
    const region = card(page, "Zeke 0.2.0 is available");
    expect(region.textContent).toContain("You have 0.1.0.");
    expect(checkButton(page).hasAttribute("disabled")).toBe(false);

    await user.click(within(region).getByRole("button", { name: "Download Zeke 0.2.0" }));
    expect(zeke.updateCalls).toEqual([{ name: "downloadUpdate" }]);
    expect(await within(page).findByRole("region", { name: "Checking for updates…" })).toBeTruthy();
  });

  it("offers Restart to update when ready, and restarts at once with nothing typed", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      answerUpdates: { installUpdate: restarting },
    });
    const user = userEvent.setup();
    const page = await openUpdates(zeke);
    const region = card(page, "Zeke 0.2.0 is ready");
    expect(region.textContent).toContain(
      "You have 0.1.0. Restart to finish updating; it takes a few seconds.",
    );
    expect(region.textContent).toContain("Messages you sent or queued are kept.");
    expect(region.textContent).toContain(
      "If you have typed text you haven't sent, Zeke asks before restarting.",
    );
    expect(checkButton(page).hasAttribute("disabled")).toBe(false);

    await user.click(within(region).getByRole("button", { name: "Restart to update" }));
    expect(zeke.updateCalls).toEqual([{ name: "installUpdate" }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    const restartingCard = await within(page).findByRole("region", {
      name: "Restarting to update…",
    });
    expect(within(restartingCard).queryByRole("button")).toBeNull();
    expect(checkButton(page).hasAttribute("disabled")).toBe(true);
  });

  it("says why the check failed, and Check now reads Try again", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine, updates: checkFailed });
    const user = userEvent.setup();
    const page = await openUpdates(zeke);
    expect(card(page, "Zeke could not check for updates").textContent).toContain(
      "Check your connection and try again.",
    );
    const button = within(page).getByRole("button", { name: "Try again" });
    await user.click(button);
    expect(zeke.updateCalls).toEqual([{ name: "checkForUpdates" }]);
  });

  it("says a download failed", async () => {
    const page = await openUpdates(
      stubZeke({ view: signedIn, workspaces: adaInEngine, updates: downloadFailed }),
    );
    expect(card(page, "Zeke could not download the update")).toBeTruthy();
    expect(within(page).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says why the restart did not happen under a card that is still ready", async () => {
    const notice = "Zeke could not confirm the update. Check your connection and try again.";
    const page = await openUpdates(
      stubZeke({ view: signedIn, workspaces: adaInEngine, updates: { ...ready, notice } }),
    );
    expect(card(page, "Zeke 0.2.0 is ready")).toBeTruthy();
    expect(within(page).getByText(notice)).toBeTruthy();
  });

  it("offers nothing after a failed install, Check now included", async () => {
    const page = await openUpdates(
      stubZeke({ view: signedIn, workspaces: adaInEngine, updates: stopped }),
    );
    const region = card(page, "Zeke could not install the update");
    expect(region.textContent).toContain("Quit Zeke and open it again to try once more.");
    expect(within(region).queryByRole("button")).toBeNull();
    expect(checkButton(page).hasAttribute("disabled")).toBe(true);
  });

  it("shows a quiet line and no card in a copy that does not update itself", async () => {
    const page = await openUpdates(
      stubZeke({ view: signedIn, workspaces: adaInEngine, updates: unavailable }),
    );
    expect(within(page).getByText("This copy of Zeke does not update itself.")).toBeTruthy();
    expect(within(page).queryAllByRole("region")).toHaveLength(0);
    expect(checkButton(page).hasAttribute("disabled")).toBe(true);
    expect(
      within(page)
        .getByRole("switch", { name: "Download updates automatically" })
        .hasAttribute("disabled"),
    ).toBe(true);
  });
});

/** The section alone, over the fake main process, with or without text not sent. */
function Section({ hasDrafts }: { hasDrafts: boolean }) {
  const releaseNotesButton = useRef<HTMLButtonElement>(null);
  return (
    <UpdatesSettings
      updates={useUpdates()}
      releaseNotes={useReleaseNotes()}
      hasDrafts={() => hasDrafts}
      releaseNotesButton={releaseNotesButton}
      onOpenReleaseNotes={() => {}}
    />
  );
}

describe("Settings › Updates' Restart to update", () => {
  it("never restarts on its own, and asks first when text typed would be lost", async () => {
    const zeke = stubZeke({ updates: ready, answerUpdates: { installUpdate: restarting } });
    const user = userEvent.setup();
    render(<Section hasDrafts />);
    const region = await screen.findByRole("region", { name: "Zeke 0.2.0 is ready" });
    expect(zeke.updateCalls).toEqual([]);

    const restart = within(region).getByRole("button", { name: "Restart to update" });
    await user.click(restart);
    const question = await screen.findByRole("alertdialog", { name: "Restart to update?" });
    await user.click(within(question).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.updateCalls).toEqual([]);
    expect(document.activeElement).toBe(restart);

    await user.click(restart);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Restart" }),
    );
    expect(zeke.updateCalls).toEqual([{ name: "installUpdate" }]);
    expect(await screen.findByRole("region", { name: "Restarting to update…" })).toBeTruthy();
  });
});

describe("Settings › Updates' rows", () => {
  it("checks now with the one Check now button", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      answerUpdates: { checkForUpdates: checking },
    });
    const user = userEvent.setup();
    const page = await openUpdates(zeke);
    await user.click(checkButton(page));
    expect(zeke.updateCalls).toEqual([{ name: "checkForUpdates" }]);
    expect(await within(page).findByRole("region", { name: "Checking for updates…" })).toBeTruthy();
    expect(within(page).getAllByRole("button", { name: /Check now|Try again/ })).toHaveLength(1);
  });

  it("turns automatic downloads off and on with the switch", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      answerUpdates: { setAutomaticDownloads: { ...idleUpdates, automaticDownloads: false } },
    });
    const user = userEvent.setup();
    const page = await openUpdates(zeke);
    const toggle = within(page).getByRole("switch", { name: "Download updates automatically" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(within(page).getByText(/never restarts on its own/)).toBeTruthy();

    await user.click(toggle);
    expect(zeke.updateCalls).toEqual([{ name: "setAutomaticDownloads", on: false }]);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("says the app's status from the main process's health report", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      getHealthReport: () => Promise.resolve({ ...report, checkedAt: new Date().toISOString() }),
    });
    const page = await openUpdates(zeke);
    expect(await within(page).findByText("App status: OK · checked just now")).toBeTruthy();
  });

  it("says it is checking the app's status until the main process answers", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      getHealthReport: () => new Promise<HealthReportEncoded>(() => {}),
    });
    const page = await openUpdates(zeke);
    expect(within(page).getByText("Checking app status…")).toBeTruthy();
  });

  it("says the app is not answering when the health report fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      getHealthReport: () => Promise.reject(new Error("no answer")),
    });
    const page = await openUpdates(zeke);
    expect(await within(page).findByText("App status: not answering")).toBeTruthy();
    expect(within(page).queryByText(/App status: OK/)).toBeNull();
    expect(logged).toHaveBeenCalled();
  });

  it("opens the release notes from the version row's button", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    const user = userEvent.setup();
    const page = await openUpdates(zeke);
    await user.click(within(page).getByRole("button", { name: "Release notes" }));
    expect(await screen.findByRole("main", { name: "Release notes" })).toBeTruthy();
  });

  it("names the version running and its chip", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    const page = await openUpdates(zeke);
    expect(within(page).getByText("Zeke 0.1.0 for Mac (Apple silicon)")).toBeTruthy();
    act(() => zeke.pushUpdates({ ...idleUpdates, chip: "x64" }));
    expect(await within(page).findByText("Zeke 0.1.0 for Mac (Intel)")).toBeTruthy();
    act(() => zeke.pushUpdates({ ...unavailable, platform: "linux", chip: "x64" }));
    expect(await within(page).findByText("Zeke 0.1.0 for Linux")).toBeTruthy();
  });
});

describe("useHealthReport", () => {
  it("asks once on mount, asks again with recheck, and drops an answer after unmount", async () => {
    const answers: Array<(answer: HealthReportEncoded) => void> = [];
    stubZeke({ getHealthReport: () => new Promise((resolve) => answers.push(resolve)) });
    const { result, unmount } = renderHook(() => useHealthReport());
    expect(answers).toHaveLength(1);
    expect(result.current.report).toBeUndefined();

    act(() => answers[0]?.(report));
    await waitFor(() => expect(result.current.report).toEqual(report));

    let rechecked: Promise<void> | undefined;
    act(() => {
      rechecked = result.current.recheck();
    });
    expect(answers).toHaveLength(2);
    const later = { ...report, checkedAt: "2026-11-26T12:05:00.000Z" };
    await act(async () => {
      answers[1]?.(later);
      await rechecked;
    });
    expect(result.current.report).toEqual(later);

    const logged = vi.spyOn(console, "error");
    const second = renderHook(() => useHealthReport());
    second.unmount();
    act(() => answers[2]?.(report));
    await Promise.resolve();
    expect(second.result.current.report).toBeUndefined();
    expect(logged).not.toHaveBeenCalled();
    unmount();
  });
});

/** What describes the account menu's button: its tooltip. */
const accountMenuDescription = () => {
  const button = screen.getByRole("button", { name: "Account menu" });
  const id = button.getAttribute("aria-describedby");
  return id === null ? "" : (document.getElementById(id)?.textContent ?? "");
};

describe("An update seen from everywhere", () => {
  it("marks the account menu and the Updates section while ready or available", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Account menu" })).toBeTruthy();

    expect(accountMenuDescription()).toBe("Account menu");
    act(() => zeke.pushUpdates(ready));
    await waitFor(() => expect(accountMenuDescription()).toBe("Account menu · Update ready"));
    act(() => zeke.pushOpenSettings("general"));
    const list = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(within(list).getByRole("button", { name: "Updates, Update ready" })).toBeTruthy();

    act(() => zeke.pushUpdates(available));
    await waitFor(() => expect(accountMenuDescription()).toBe("Account menu · Update available"));
    expect(within(list).getByRole("button", { name: "Updates, Update available" })).toBeTruthy();

    act(() => zeke.pushUpdates(downloading));
    await waitFor(() => expect(accountMenuDescription()).toBe("Account menu"));
    expect(within(list).getByRole("button", { name: "Updates" })).toBeTruthy();
  });

  it("restarts from the account menu's row when nothing is typed", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      answerUpdates: { installUpdate: restarting },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    const menu = await screen.findByRole("menu", { name: "Account menu" });
    // The row needs the window's first updates view, which can land after the menu opens.
    const restart = await within(menu).findByRole("menuitem", { name: /Restart$/ });
    expect(menu.textContent).toContain("Zeke 0.2.0 is ready");
    await user.click(restart);
    await waitFor(() => expect(zeke.updateCalls).toEqual([{ name: "installUpdate" }]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks first from the account menu's row when text typed would be lost", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: oneWorkspace,
      channels: generalChannel,
      messages: generalMessages,
      updates: ready,
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(
      await screen.findByRole("textbox", { name: "Message #general" }),
      "Half a thought",
    );

    await user.click(screen.getByRole("button", { name: "Account menu" }));
    const menu = await screen.findByRole("menu", { name: "Account menu" });
    await user.click(await within(menu).findByRole("menuitem", { name: /Restart$/ }));
    const question = await screen.findByRole("alertdialog", { name: "Restart to update?" });
    expect(question.textContent).toContain("Text you have typed but not sent will be lost.");
    await user.click(within(question).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(zeke.updateCalls).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(
      within(await screen.findByRole("menu", { name: "Account menu" })).getByRole("menuitem", {
        name: /Restart$/,
      }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Restart" }),
    );
    expect(zeke.updateCalls).toEqual([{ name: "installUpdate" }]);
  });

  it("opens Settings at Updates from the account menu's row while one is available", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine, updates: available });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    const menu = await screen.findByRole("menu", { name: "Account menu" });
    const view = await within(menu).findByRole("menuitem", { name: /View$/ });
    expect(menu.textContent).toContain("Zeke 0.2.0 is available");
    await user.click(view);
    expect(await screen.findByRole("main", { name: "Updates" })).toBeTruthy();
    expect(zeke.updateCalls).toEqual([]);
  });

  it("offers no Check for updates… in a copy that does not update itself", async () => {
    stubZeke({ view: signedIn, workspaces: adaInEngine, updates: unavailable });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    const menu = await screen.findByRole("menu", { name: "Account menu" });
    expect(within(menu).getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Check for updates…" })).toBeNull();
  });

  it("opens Settings at Updates and checks from the account menu's Check for updates…", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      answerUpdates: { checkForUpdates: checking },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Account menu" }));
    const menu = await screen.findByRole("menu", { name: "Account menu" });
    await user.click(await within(menu).findByRole("menuitem", { name: "Check for updates…" }));
    const page = await screen.findByRole("main", { name: "Updates" });
    expect(zeke.updateCalls).toEqual([{ name: "checkForUpdates" }]);
    expect(await within(page).findByRole("region", { name: "Checking for updates…" })).toBeTruthy();
  });
});

const engineId = "w-engine";

const oneWorkspace: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "owner" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
  notice: null,
};

const general = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 1,
  conversation: null,
} as const;

const generalChannel: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const generalMessages: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [],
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
  },
};
