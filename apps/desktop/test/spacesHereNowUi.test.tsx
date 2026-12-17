// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * "2 here now" (board A2): after a document's title on its Space's home,
 * and in the Docs sidebar under its Space, while people have it open;
 * nothing at 0, and nothing for a count said for another Space.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const board = "60000000-0000-4000-8000-000000000002";
const spaces = [fakeSpaceSummary(q1, "Q1 planning"), fakeSpaceSummary(board, "Board materials")];

const review = fakeDoc("d-review", "Q4 business review", {
  spaceId: q1,
  kind: "slides",
  isShared: true,
  isOwner: false,
  ownerId: "u-priya",
  ownerName: "Priya Raman",
});
const agenda = fakeDoc("d-agenda", "Agenda", { spaceId: q1, isShared: true });

const counted = (hereNow: ReadonlyArray<{ docId: string; spaceId: string; count: number }>) =>
  adaSpaces(spaces, { hereNow });

const launch = () => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([review, agenda]),
    spaces: counted([{ docId: review.id, spaceId: q1, count: 2 }]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning") },
  });
  render(<App />);
  return zeke;
};

const hereNowIn = (element: HTMLElement) =>
  [...element.querySelectorAll("[data-here-now]")].map((label) => label.textContent);

describe("here now (A2)", () => {
  it("says how many people have a Space doc open, on its home and in the sidebar", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const list = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(
      within(list).getByRole("button", { name: "Show the documents of Q1 planning" }),
    );
    const sidebarDocs = within(list).getByRole("list", { name: "Q1 planning" });
    // Read as one name: "Q4 business review, 2 here now".
    const sidebarRow = within(sidebarDocs).getByRole("button", {
      name: "Q4 business review, 2 here now",
    });
    expect(sidebarRow.querySelector(".text-online")?.textContent).toContain("2 here now");
    expect(hereNowIn(sidebarDocs)).toEqual([", 2 here now"]);

    await user.click(within(list).getByRole("button", { name: "Q1 planning" }));
    const main = await screen.findByRole("main", { name: "Q1 planning" });
    const rows = within(within(main).getByRole("list", { name: "Documents" }));
    const homeRow = rows.getAllByRole("button", { name: /^Q4 business review, 2 here now/ })[0];
    const label = homeRow?.querySelector("[data-here-now]");
    expect(label?.className).toContain("text-online");
    expect(label?.className).toContain("text-[13px]/5");
    // Nobody in the agenda: it says nothing.
    const agendaRow = rows.getAllByRole("button", { name: /Agenda/ })[0];
    expect(agendaRow?.querySelector("[data-here-now]")).toBeNull();

    // The last person left: the count goes, everywhere.
    act(() => zeke.pushSpaces(counted([])));
    expect(hereNowIn(main)).toEqual([]);
    expect(hereNowIn(docsNav())).toEqual([]);
  });

  it("shows no count said for another Space than the doc's", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    act(() => zeke.pushSpaces(counted([{ docId: review.id, spaceId: board, count: 3 }])));
    const list = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(
      within(list).getByRole("button", { name: "Show the documents of Q1 planning" }),
    );
    expect(hereNowIn(docsNav())).toEqual([]);
  });
});
