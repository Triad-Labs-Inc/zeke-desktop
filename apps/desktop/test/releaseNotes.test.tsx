// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ReleaseNotesViewEncoded, UpdatesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  adaInEngine,
  emptyView,
  idleUpdates,
  installDialogShims,
  runningReleaseNotes,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const signedIn = { ...emptyView, accounts: [adaAccount] };

type Release = ReleaseNotesViewEncoded["releases"][number];

const [firstRelease] = runningReleaseNotes.releases;
if (firstRelease === undefined) {
  throw new Error("The fake notes hold a release.");
}

const newRelease: Release = {
  version: "0.2.0",
  date: "2026-12-10",
  headline: "Threads get faster.",
  changes: [
    "Replies open at once.",
    "A new thread panel.",
    "Typing in threads.",
    "A fourth change.",
  ],
  fixed: ["Messages no longer arrive twice."],
};

const ready: UpdatesViewEncoded = { ...idleUpdates, status: "ready", newVersion: "0.2.0" };
const available: UpdatesViewEncoded = {
  ...idleUpdates,
  status: "available",
  newVersion: "0.2.0",
  automaticDownloads: false,
};

/** The notes once 0.2.0 is downloaded and its published notes read. */
const readyNotes: ReleaseNotesViewEncoded = {
  ...runningReleaseNotes,
  releases: [newRelease, { ...firstRelease, date: "2026-11-29" }],
  announcedVersion: "0.2.0",
  published: "loaded",
};

/** Opens Settings at Updates, as the Mac menu's Check for Updates… does, and resolves to the page. */
async function openUpdates(zeke: ReturnType<typeof stubZeke>) {
  render(<App />);
  act(() => zeke.pushOpenSettings("updates"));
  return screen.findByRole("main", { name: "Updates" });
}

/** Opens the release notes from Settings › Updates' Version row, and resolves to the page. */
async function openReleaseNotes(zeke: ReturnType<typeof stubZeke>) {
  const user = userEvent.setup();
  const updates = await openUpdates(zeke);
  await user.click(within(updates).getByRole("button", { name: "Release notes" }));
  return screen.findByRole("main", { name: "Release notes" });
}

describe("What's new on the Updates card", () => {
  it("lists the first three changes of the update ready", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: readyNotes,
    });
    const page = await openUpdates(zeke);
    // Found, not read at once: the updates view and the notes reach the page
    // a moment after it opens on a busy machine.
    const card = await within(page).findByRole("region", { name: "Zeke 0.2.0 is ready" });
    const whatsNew = await within(card).findByRole("region", { name: "What's new in 0.2.0" });
    expect(
      within(whatsNew)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Replies open at once.", "A new thread panel.", "Typing in threads."]);
  });

  it("lists them on the card of an update available too", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: available,
      releaseNotes: readyNotes,
    });
    const page = await openUpdates(zeke);
    const card = within(page).getByRole("region", { name: "Zeke 0.2.0 is available" });
    expect(within(card).getByRole("region", { name: "What's new in 0.2.0" })).toBeTruthy();
  });

  it("shows nothing in its place while the notes are not known", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: { ...runningReleaseNotes, announcedVersion: "0.2.0", published: "loading" },
    });
    const page = await openUpdates(zeke);
    const card = within(page).getByRole("region", { name: "Zeke 0.2.0 is ready" });
    expect(within(card).queryByRole("region", { name: "What's new in 0.2.0" })).toBeNull();
    expect(within(card).queryByText(/Loading/)).toBeNull();

    act(() => zeke.pushReleaseNotes(readyNotes));
    expect(await within(card).findByRole("region", { name: "What's new in 0.2.0" })).toBeTruthy();
  });
});

describe("The release notes page", () => {
  it("lists every release with its pill, day, headline, changes and fixes, and asks for the notes", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: readyNotes,
    });
    const page = await openReleaseNotes(zeke);
    // Updates stays selected in the list.
    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(sections)
        .getByRole("button", { name: /^Updates/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(zeke.releaseNotesCalls).toEqual(["refreshReleaseNotes"]);

    const releases = within(page).getAllByRole("article");
    expect(
      releases.map((release) => within(release).getByRole("heading", { level: 2 }).textContent),
    ).toEqual(["Zeke 0.2.0", "Zeke 0.1.0"]);
    const [next, installed] = releases;
    if (next === undefined || installed === undefined) {
      throw new Error("Expected two releases.");
    }
    expect(within(next).getByText("Ready to install")).toBeTruthy();
    expect(within(next).queryByText("Installed")).toBeNull();
    expect(within(next).getByText("10 Dec 2026")).toBeTruthy();
    expect(within(next).getByText("Threads get faster.")).toBeTruthy();
    expect(within(next).getByText("A fourth change.")).toBeTruthy();
    expect(within(next).getByRole("heading", { name: "Fixed" })).toBeTruthy();
    expect(within(next).getByText("Messages no longer arrive twice.")).toBeTruthy();

    expect(within(installed).getByText("Installed")).toBeTruthy();
    expect(within(installed).getByText("29 Nov 2026")).toBeTruthy();
    expect(within(installed).getByText("The first release of Zeke for Mac.")).toBeTruthy();
    expect(within(installed).queryByRole("heading", { name: "Fixed" })).toBeNull();
  });

  it("leaves out the day it does not know", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    const page = await openReleaseNotes(zeke);
    const [release] = within(page).getAllByRole("article");
    if (release === undefined) {
      throw new Error("Expected a release.");
    }
    expect(within(release).getByText("Installed")).toBeTruthy();
    expect(release.querySelector("time")).toBeNull();
  });

  it("shows the notes as the characters they are, never as HTML or Markdown", async () => {
    const hostile: Release = {
      ...newRelease,
      headline: "<b>bold</b> and **stars**",
      changes: ["<img src=x onerror=alert(1)>", "`code` and [link](x)"],
    };
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: { ...readyNotes, releases: [hostile, firstRelease] },
    });
    const page = await openReleaseNotes(zeke);
    expect(within(page).getByText("<b>bold</b> and **stars**")).toBeTruthy();
    expect(within(page).getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
    expect(within(page).getByText("`code` and [link](x)")).toBeTruthy();
    expect(page.querySelector("b, img, strong, code, a")).toBeNull();
  });

  it("says the notes of the update are loading, then shows them", async () => {
    const loading: ReleaseNotesViewEncoded = {
      ...runningReleaseNotes,
      announcedVersion: "0.2.0",
      published: "loading",
    };
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: loading,
    });
    const page = await openReleaseNotes(zeke);
    expect(within(page).getByText("Loading the notes for Zeke 0.2.0…")).toBeTruthy();
    // The bundled notes show meanwhile.
    expect(within(page).getByText("The first release of Zeke for Mac.")).toBeTruthy();

    act(() => zeke.pushReleaseNotes(readyNotes));
    expect(await within(page).findByText("Threads get faster.")).toBeTruthy();
    expect(within(page).queryByText(/Loading the notes/)).toBeNull();
  });

  it("says the notes could not load, and tries again", async () => {
    const failed: ReleaseNotesViewEncoded = {
      ...runningReleaseNotes,
      announcedVersion: "0.2.0",
      published: "failed",
    };
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: failed,
      answerReleaseNotes: { refreshReleaseNotes: failed },
    });
    const user = userEvent.setup();
    const page = await openReleaseNotes(zeke);
    expect(
      within(page).getByText(
        "Zeke could not load the notes for Zeke 0.2.0. Check your connection.",
      ),
    ).toBeTruthy();
    expect(within(page).getByText("The first release of Zeke for Mac.")).toBeTruthy();
    await user.click(within(page).getByRole("button", { name: "Try again" }));
    expect(zeke.releaseNotesCalls).toEqual(["refreshReleaseNotes", "refreshReleaseNotes"]);
  });

  it("goes back to Updates with its back row, and Escape closes Settings", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    const user = userEvent.setup();
    const page = await openReleaseNotes(zeke);
    expect(document.activeElement).toBe(
      within(page).getByRole("heading", { name: "Release notes" }),
    );
    await user.click(within(page).getByRole("button", { name: "Back to Updates" }));
    expect(await screen.findByRole("main", { name: "Updates" })).toBeTruthy();
    // The focus goes back to the button that opened the page.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Release notes" }));

    await user.click(screen.getByRole("button", { name: "Release notes" }));
    expect(await screen.findByRole("main", { name: "Release notes" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Release notes" })).toBeNull());
  });
});

describe("Updated to", () => {
  const justUpdated: ReleaseNotesViewEncoded = { ...runningReleaseNotes, justUpdated: true };

  it("shows once after a restart into a new version, and Dismiss hides it", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      releaseNotes: justUpdated,
      answerReleaseNotes: { dismissUpdatedNotice: runningReleaseNotes },
    });
    const user = userEvent.setup();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Updated to Zeke 0.1.0" });
    expect(within(card).getByText("The first release of Zeke for Mac.")).toBeTruthy();
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    expect(zeke.releaseNotesCalls).toEqual(["dismissUpdatedNotice"]);
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Updated to Zeke 0.1.0" })).toBeNull(),
    );
  });

  it("opens the release notes with See what's new, and hides for good", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      releaseNotes: justUpdated,
      answerReleaseNotes: { dismissUpdatedNotice: runningReleaseNotes },
    });
    const user = userEvent.setup();
    render(<App />);
    const card = await screen.findByRole("region", { name: "Updated to Zeke 0.1.0" });
    await user.click(within(card).getByRole("button", { name: "See what's new" }));
    expect(await screen.findByRole("main", { name: "Release notes" })).toBeTruthy();
    await waitFor(() => expect(zeke.releaseNotesCalls).toContain("dismissUpdatedNotice"));
    expect(screen.queryByRole("region", { name: "Updated to Zeke 0.1.0" })).toBeNull();
  });

  it("is dismissed by opening the release notes from Settings › Updates", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      releaseNotes: justUpdated,
      answerReleaseNotes: { dismissUpdatedNotice: runningReleaseNotes },
    });
    const user = userEvent.setup();
    const updates = await openUpdates(zeke);
    expect(await screen.findByRole("region", { name: "Updated to Zeke 0.1.0" })).toBeTruthy();
    await user.click(within(updates).getByRole("button", { name: "Release notes" }));
    expect(await screen.findByRole("main", { name: "Release notes" })).toBeTruthy();
    await waitFor(() => expect(zeke.releaseNotesCalls).toContain("dismissUpdatedNotice"));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Updated to Zeke 0.1.0" })).toBeNull(),
    );
  });

  it("is not shown on a first install", async () => {
    stubZeke({ view: signedIn, workspaces: adaInEngine });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Account menu" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Updated to/ })).toBeNull();
  });

  it("gives way to Update ready", async () => {
    stubZeke({
      view: signedIn,
      workspaces: adaInEngine,
      updates: ready,
      releaseNotes: justUpdated,
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Update ready" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Updated to/ })).toBeNull();
  });
});
