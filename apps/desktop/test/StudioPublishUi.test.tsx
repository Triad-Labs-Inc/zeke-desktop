// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioLibraryFile, StudioLibraryFileVersion } from "@zeke/shared";
import { OpenDocContext } from "../src/renderer/components/doc-message-card.tsx";
import { StudioPublishBar } from "../src/renderer/components/studio/studio-publish-bar.tsx";
import { StudioSlidesDocument } from "../src/renderer/components/studio/studio-slides-document.tsx";
import {
  canTryAgain,
  publishSpacesFor,
  initialStudioPublishState,
  studioPublishReducer,
} from "../src/renderer/lib/studioPublish.ts";
import type {
  StudioPublishAnswer,
  StudioPublishedCopy,
  StudioPublishRequest,
  StudioPublishZekeApi,
} from "../src/studioPublishIpc.ts";
import { studioNameWithoutExtension, studioPublishNotices } from "../src/studioPublishKinds.ts";
import type { StudioLibraryFileSlidesPreviewPayload } from "../src/studioIpc.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { makeViewerDeckV1, migrateV1Deck, refuseSlidesImages } from "./studioSlidesFixtures.ts";

installDialogShims();

const scope = { accountId: "ada-id", workspaceId: "w-engine" } as const;

const spacesView = adaSpaces([
  fakeSpaceSummary("s-ops", "Operations"),
  fakeSpaceSummary("s-board", "Board", { role: "view" }),
  fakeSpaceSummary("s-review", "Reviews", { role: "comment" }),
  fakeSpaceSummary("s-fin", "Finance"),
]);

const copy: StudioPublishedCopy = {
  requestId: "r-1",
  spaceId: "s-fin",
  spaceName: "Finance",
  docId: "doc-1",
  title: "Q4 forecast",
  publishedAt: "2026-12-18T10:00:00.000Z",
};

/** A fake publish whose answers the test gives, one per request. */
const makeApi = (listed: ReadonlyArray<StudioPublishedCopy> = []) => {
  const requests: Array<StudioPublishRequest> = [];
  const answers: Array<(answer: StudioPublishAnswer) => void> = [];
  const cancels: Array<string> = [];
  const api = {
    publishStudioDocument: vi.fn<StudioPublishZekeApi["publishStudioDocument"]>((request) => {
      requests.push(request);
      return new Promise<StudioPublishAnswer>((resolve) => answers.push(resolve));
    }),
    cancelStudioPublish: vi.fn<StudioPublishZekeApi["cancelStudioPublish"]>(({ requestId }) => {
      cancels.push(requestId);
      return Promise.resolve(true);
    }),
    listStudioPublishedCopies: vi.fn<StudioPublishZekeApi["listStudioPublishedCopies"]>(() =>
      Promise.resolve(listed),
    ),
  };
  const answer = async (next: StudioPublishAnswer) => {
    await act(async () => {
      answers.shift()?.(next);
    });
  };
  return { api, requests, cancels, answer };
};

/** The dialog's primary button: "Publish", or "Publish to {Space}" once one is chosen. */
const publishButton = () =>
  within(screen.getByRole("dialog")).getByRole("button", { name: /^Publish( to .+)?$/ });

const renderBar = (
  api: ReturnType<typeof makeApi>["api"],
  options: { kind?: string; openDoc?: (docId: string) => void } = {},
) =>
  render(
    <OpenDocContext value={options.openDoc ?? null}>
      <StudioPublishBar
        fileId="file-1"
        documentKind={options.kind ?? "sheets"}
        title="Q4 forecast"
        scope={scope}
        api={api}
      />
    </OpenDocContext>,
  );

describe("Publish request ids", () => {
  const start = initialStudioPublishState("Plan", "s-fin", "id-1");

  it("keeps one id through Cancel, a failure and Try again", () => {
    let state = studioPublishReducer(start, { type: "start" });
    state = studioPublishReducer(state, { type: "cancelling" });
    state = studioPublishReducer(state, {
      type: "answered",
      answer: { status: "cancelled" },
      requestId: "unused",
    });
    expect(state.current).toEqual({ step: "choose", notice: studioPublishNotices.cancelled });
    state = studioPublishReducer(state, { type: "start" });
    for (const reason of ["unreachable", "failed"] as const) {
      state = studioPublishReducer(state, {
        type: "answered",
        answer: { status: "failed", reason, message: "No server." },
        requestId: "unused",
      });
      expect(state.current.step).toBe("failed");
      state = studioPublishReducer(state, { type: "start" });
    }
    expect(state.requestId).toBe("id-1");
  });

  it("takes a new id after every failure Try again cannot retry, so Back and Publish never resend the old one", () => {
    const reasons = [
      "too-large",
      "not-publishable",
      "studio-unavailable",
      "not-signed-in",
      "space-gone",
      "copy-deleted",
      "not-allowed",
      "refused",
    ] as const;
    for (const reason of reasons) {
      expect(canTryAgain(reason)).toBe(false);
      const failed = studioPublishReducer(studioPublishReducer(start, { type: "start" }), {
        type: "answered",
        answer: { status: "failed", reason, message: "No." },
        requestId: "id-2",
      });
      expect(failed.current.step).toBe("failed");
      expect(failed.requestId).toBe("id-2");
      const back = studioPublishReducer(failed, { type: "back" });
      expect(studioPublishReducer(back, { type: "start" }).requestId).toBe("id-2");
    }
  });

  it("takes a new id once published", () => {
    const published = studioPublishReducer(studioPublishReducer(start, { type: "start" }), {
      type: "answered",
      answer: { status: "published", copy },
      requestId: "id-2",
    });
    expect(published.current).toEqual({ step: "published", copy });
    expect(published.requestId).toBe("id-2");
  });

  it("takes a new id when the copy the old one made was deleted", () => {
    const publishing = studioPublishReducer(start, { type: "start" });
    const deleted = studioPublishReducer(publishing, {
      type: "answered",
      answer: {
        status: "failed",
        reason: "copy-deleted",
        message: studioPublishNotices.copyDeleted,
      },
      requestId: "id-2",
    });
    expect(deleted.current.step).toBe("failed");
    expect(deleted.requestId).toBe("id-2");
    const back = studioPublishReducer(deleted, { type: "back" });
    expect(studioPublishReducer(back, { type: "start" }).requestId).toBe("id-2");
  });

  it("makes a new id when the Space or the name changes, never while publishing", () => {
    const otherSpace = studioPublishReducer(start, {
      type: "choose-space",
      spaceId: "s-ops",
      requestId: "id-2",
    });
    expect(otherSpace.requestId).toBe("id-2");
    const renamed = studioPublishReducer(start, {
      type: "edit-title",
      title: "Plan v2",
      requestId: "id-3",
    });
    expect(renamed.requestId).toBe("id-3");
    const sameSpace = studioPublishReducer(start, {
      type: "choose-space",
      spaceId: "s-fin",
      requestId: "id-4",
    });
    expect(sameSpace.requestId).toBe("id-1");
    const publishing = studioPublishReducer(start, { type: "start" });
    expect(
      studioPublishReducer(publishing, { type: "choose-space", spaceId: "s-ops", requestId: "x" }),
    ).toBe(publishing);
  });

  it("lists the Studio workspace's Spaces, the ones the person can edit first", () => {
    expect(publishSpacesFor(spacesView, scope)?.map(({ id, role }) => ({ id, role }))).toEqual([
      { id: "s-fin", role: "edit" },
      { id: "s-ops", role: "edit" },
      { id: "s-board", role: "view" },
      { id: "s-review", role: "comment" },
    ]);
    expect(
      publishSpacesFor(spacesView, { accountId: "ada-id", workspaceId: "w-other" }),
    ).toBeUndefined();
  });

  it("names the copy after the file, without Studio's extension", () => {
    expect(studioNameWithoutExtension("Q4 forecast.sheets.json")).toBe("Q4 forecast");
    expect(studioNameWithoutExtension("Budget.xlsx")).toBe("Budget.xlsx");
    expect(studioNameWithoutExtension("Board deck.SLIDES.JSON")).toBe("Board deck");
    expect(studioNameWithoutExtension("notes.json")).toBe("notes.json");
  });

  it("offers Try again only where sending the same publish again can help", () => {
    expect(canTryAgain("unreachable")).toBe(true);
    expect(canTryAgain("failed")).toBe(true);
    for (const reason of [
      "too-large",
      "not-publishable",
      "studio-unavailable",
      "not-signed-in",
      "space-gone",
      "not-allowed",
      "copy-deleted",
      "refused",
    ] as const) {
      expect([reason, canTryAgain(reason)]).toEqual([reason, false]);
    }
  });

  it("never says nothing was published when the server may have the copy", () => {
    for (const notice of [studioPublishNotices.unreachable, studioPublishNotices.cancelled]) {
      expect(notice).not.toContain("Nothing was published");
      expect(notice).toContain("duplicate");
    }
    expect(studioPublishNotices.refused).not.toContain("MB");
  });
});

describe("Publish to Space dialog", () => {
  afterEach(() => {
    cleanup();
  });

  it("is offered for a workbook, a deck and a doc, and for no other kind", async () => {
    stubZeke({ spaces: spacesView });
    const { unmount } = renderBar(makeApi().api, { kind: "pptx" });
    expect(screen.queryByRole("button", { name: "Publish to a Space" })).toBeNull();
    expect(screen.queryByTestId("studio-publish-bar")).toBeNull();
    unmount();
    for (const kind of ["sheets", "slides", "doc"]) {
      const view = renderBar(makeApi().api, { kind });
      expect(await screen.findByRole("button", { name: "Publish to a Space" })).toBeTruthy();
      view.unmount();
    }
  });

  it("lists editable Spaces, says what goes and what never does, and publishes", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    const openDoc = vi.fn<(docId: string) => void>();
    renderBar(fake.api, { openDoc });

    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe("Publish a copy of “Q4 forecast”");
    expect(
      within(dialog).getByText(
        "The copy goes to a Space. Your private sheet stays here, unchanged.",
      ),
    ).toBeTruthy();
    const radios = within(dialog).getAllByRole("radio");
    expect(radios.map((radio) => radio.closest("label")?.textContent)).toEqual([
      "Finance1 member · you can edit",
      "Operations1 member · you can edit",
      "Board1 member · you can only view",
      "Reviews1 member · you can only comment",
    ]);
    // Spaces where the person can't edit show, dimmed, and can't be chosen.
    expect(
      radios[2]!.getAttribute("aria-disabled") ?? radios[2]!.getAttribute("data-disabled"),
    ).not.toBeNull();
    expect(radios[2]!.closest("label")?.className).toContain("opacity-45");
    const included = within(dialog).getByRole("list", { name: "Included" });
    expect(included.textContent).toContain("Sheets, inputs and formulas");
    expect(included.textContent).toContain("Formatting");
    expect(included.textContent).toContain("Charts");
    const never = within(dialog).getByRole("list", { name: "Never included" });
    for (const item of [
      "This chat and your prompts",
      "Other files in your library",
      "The sheet's version history",
    ]) {
      expect(never.textContent).toContain(item);
    }

    const publish = publishButton();
    expect(publish.hasAttribute("disabled")).toBe(true);
    await user.click(radios[0]!);
    expect(publishButton().textContent).toBe("Publish to Finance");
    expect(within(dialog).getByText("1 person will be able to open it.")).toBeTruthy();
    const name = within(dialog).getByLabelText("Name in the Space");
    expect(within(dialog).getByDisplayValue("Q4 forecast")).toBe(name);
    await user.clear(name);
    await user.type(name, "Q4 forecast (board)");
    await user.click(publishButton());

    // Progress, then Cancel: the same publish stops.
    expect(await screen.findByText("Publishing to Finance…")).toBeTruthy();
    expect(screen.getByText(/It appears in the Space when it's done\./)).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fake.cancels).toEqual([fake.requests[0]?.requestId]);
    await fake.answer({ status: "cancelled" });
    expect(await screen.findByText(studioPublishNotices.cancelled)).toBeTruthy();

    // Publishing again as it was is the same publish: the same id.
    await user.click(publishButton());
    await fake.answer({
      status: "failed",
      reason: "unreachable",
      message: studioPublishNotices.unreachable,
    });
    expect(await screen.findByText("Couldn't publish to Finance")).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "Close" }).some((each) => each.textContent === "Close"),
    ).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("may already be in the Space");
    expect(screen.getByRole("alert").textContent).not.toContain("Nothing was published");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await fake.answer({
      status: "published",
      copy: { ...copy, requestId: fake.requests[2]!.requestId, title: "Q4 forecast (board)" },
    });

    expect(fake.requests.map((each) => each.requestId)).toEqual([
      fake.requests[0]!.requestId,
      fake.requests[0]!.requestId,
      fake.requests[0]!.requestId,
    ]);
    expect(fake.requests[0]).toMatchObject({
      fileId: "file-1",
      spaceId: "s-fin",
      title: "Q4 forecast (board)",
      expectedScope: scope,
    });

    expect(await screen.findByText("Published to Finance")).toBeTruthy();
    expect(
      screen.getByText(
        "“Q4 forecast (board)” is in the Space. Changes you make here won't reach it, and theirs won't reach you.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Open in the Space" }),
    );
    expect(openDoc).toHaveBeenCalledWith("doc-1");

    // Studio now says where it went, under "Studio · Only you".
    const bar = screen.getByTestId("studio-publish-bar");
    expect(bar.textContent).toContain("Studio · Only you");
    const note = await screen.findByTestId("studio-published-note");
    expect(note.textContent).toContain("Published to Finance on");
  });

  it("a failure that needs a change offers Back, not Try again; a new Space is a new publish", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    renderBar(fake.api);
    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    await user.click(publishButton());
    await fake.answer({
      status: "failed",
      reason: "too-large",
      message: "This sheet is too large to publish: its saved state is over 1.5 MB.",
    });
    expect(screen.getByRole("alert").textContent).toContain("too large to publish");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("radio", { name: "Operations" }));
    await user.click(publishButton());
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]!.requestId).not.toBe(fake.requests[0]!.requestId);
    expect(fake.requests[1]!.spaceId).toBe("s-ops");
  });

  it("reopening the dialog starts a publish of its own", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    renderBar(fake.api);
    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    await user.click(publishButton());
    await fake.answer({ status: "failed", reason: "failed", message: "Didn't work." });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    await user.click(publishButton());
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]!.requestId).not.toBe(fake.requests[0]!.requestId);
  });

  it("after Cancel, opening the dialog again publishes the same file into the same Space", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    renderBar(fake.api);
    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    await user.click(publishButton());
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await fake.answer({ status: "cancelled" });
    expect(await screen.findByText(studioPublishNotices.cancelled)).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    await user.click(publishButton());
    // The window's id is new; the main process sends the kept one for this
    // file and Space instead (`StudioPublish.test.ts`), so nothing doubles.
    expect(fake.requests.map(({ fileId, spaceId }) => ({ fileId, spaceId }))).toEqual([
      { fileId: "file-1", spaceId: "s-fin" },
      { fileId: "file-1", spaceId: "s-fin" },
    ]);
  });

  it("offers Back, not Try again, when Studio is not open or the Space refused the copy", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    renderBar(fake.api);
    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    for (const [reason, message] of [
      ["studio-unavailable", studioPublishNotices.studioUnavailable],
      ["refused", studioPublishNotices.refused],
    ] as const) {
      await user.click(publishButton());
      await fake.answer({ status: "failed", reason, message });
      expect(screen.getByRole("alert").textContent).toBe(message);
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Back" }));
    }
  });

  it("never resends a request id after a refusal: Back and Publish go under a new one", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    renderBar(fake.api);
    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    await user.click(screen.getByRole("radio", { name: "Finance" }));
    // The window's first id ends unsure, so Try again keeps it.
    await user.click(publishButton());
    await fake.answer({
      status: "failed",
      reason: "unreachable",
      message: studioPublishNotices.unreachable,
    });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    for (const [reason, message] of [
      ["not-allowed", studioPublishNotices.notAllowed],
      ["space-gone", studioPublishNotices.spaceGone],
      ["too-large", "This sheet is too large to publish."],
      ["refused", studioPublishNotices.refused],
      ["copy-deleted", studioPublishNotices.copyDeleted],
    ] as const) {
      await fake.answer({ status: "failed", reason, message });
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Back" }));
      await user.click(publishButton());
    }
    const ids = fake.requests.map((each) => each.requestId);
    expect(ids).toHaveLength(7);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids.slice(1)).size).toBe(6);
  });

  it("says so calmly when no Space can take it", async () => {
    stubZeke({
      spaces: adaSpaces([fakeSpaceSummary("s-board", "Board", { role: "view" })]),
    });
    const user = userEvent.setup();
    renderBar(makeApi().api);
    await user.click(await screen.findByRole("button", { name: "Publish to a Space" }));
    expect(
      await screen.findByText(/There is no Space in this workspace where you can edit/),
    ).toBeTruthy();
    const radio = screen.getByRole("radio");
    expect(radio.closest("label")?.textContent).toContain("you can only view");
    expect(publishButton().hasAttribute("disabled")).toBe(true);
  });

  it("shows where an earlier publish went, from this computer's record", async () => {
    stubZeke({ spaces: spacesView });
    const openDoc = vi.fn<(docId: string) => void>();
    const user = userEvent.setup();
    renderBar(makeApi([copy]).api, { openDoc });
    const note = await screen.findByTestId("studio-published-note");
    expect(note.textContent).toMatch(/^Published to Finance on \S+ \S+$/);
    expect(note.textContent).not.toContain("2026");
    await user.click(within(note).getByRole("button", { name: /Published to Finance/ }));
    expect(openDoc).toHaveBeenCalledWith("doc-1");
  });
});

const deckFile: StudioLibraryFile = {
  fileId: "file-deck",
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "leadership-deck.slides.json",
  storagePath: "library/file-deck/current/leadership-deck.slides.json",
  originalPath: null,
  displayName: "Leadership deck.slides.json",
  mimeType: "application/json",
  sizeBytes: 4096,
  latestVersionId: "ver-2",
  createdAt: "2026-12-16T00:00:00Z",
  updatedAt: "2026-12-16T00:00:00Z",
  deletedAt: null,
};

const deckVersion = (versionNumber: number): StudioLibraryFileVersion => ({
  versionId: `ver-${versionNumber}`,
  fileId: deckFile.fileId,
  versionNumber,
  snapshotPath: `library/file-deck/versions/v${versionNumber}.json`,
  sha256: "abc",
  sizeBytes: 4096,
  pinned: false,
  runId: null,
  createdAt: "2026-12-16T00:00:00Z",
});

const deckPayload = (
  versionNumber: number,
  isLatest: boolean,
): StudioLibraryFileSlidesPreviewPayload => {
  const version = deckVersion(versionNumber);
  return {
    kind: "slides",
    fileId: deckFile.fileId,
    versionId: version.versionId,
    versionNumber,
    isLatest,
    displayName: deckFile.displayName,
    relativePath: deckFile.relativePath,
    mimeType: "application/json",
    sizeBytes: 4096,
    bytes: new Uint8Array(0),
    file: deckFile,
    version,
    deck: migrateV1Deck(makeViewerDeckV1("chart-1")),
    charts: [
      {
        id: "chart-1",
        kind: "column",
        categories: ["A"],
        series: [{ id: "s1", name: "Revenue", values: [1] }],
      },
    ],
    assets: [],
    resolvedAssets: {},
  };
};

const renderDeck = (
  api: ReturnType<typeof makeApi>["api"],
  options: {
    readonly versionNumber?: number;
    readonly isLatest?: boolean;
    readonly historical?: number | null;
    readonly openDoc?: (docId: string) => void;
  } = {},
) =>
  render(
    <OpenDocContext value={options.openDoc ?? null}>
      <StudioSlidesDocument
        payload={deckPayload(options.versionNumber ?? 2, options.isLatest ?? true)}
        title={deckFile.displayName}
        historicalVersionNumber={options.historical ?? null}
        menuGroups={[]}
        onPatchDocument={async () => ({ ok: false, error: "internal_error", message: "No." })}
        onRefreshLatest={async () => undefined}
        onImportImage={refuseSlidesImages}
        presenter={undefined}
        busy={false}
        exportToDownloads={async () => ({ ok: false, message: "Not in this test." })}
        onShowExport={() => undefined}
        onClose={() => undefined}
        scope={scope}
        publishApi={api}
      />
    </OpenDocContext>,
  );

describe("Publishing a Studio deck from its editor (boards E27–E29)", () => {
  afterEach(() => {
    cleanup();
  });

  it("offers Publish to a Space in the header, says what a deck takes, and then where it went", async () => {
    stubZeke({ spaces: spacesView });
    const user = userEvent.setup();
    const fake = makeApi();
    const openDoc = vi.fn<(docId: string) => void>();
    renderDeck(fake.api, { openDoc });

    const header = screen.getByRole("heading", { name: deckFile.displayName }).closest("header")!;
    expect(header.textContent).toContain("Studio · Only you");
    // Where Share sits in a Space: before Present.
    const publishOpen = await within(header).findByRole("button", { name: "Publish to a Space" });
    const present = within(header).getByRole("button", { name: "Present" });
    expect(
      publishOpen.compareDocumentPosition(present) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByTestId("studio-publish-bar")).toBeNull();

    await user.click(publishOpen);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe(
      "Publish a copy of “Leadership deck”",
    );
    expect(
      within(dialog).getByText(
        "The copy goes to a Space. Your private deck stays here, unchanged.",
      ),
    ).toBeTruthy();
    const included = within(dialog).getByRole("list", { name: "Included" });
    for (const item of [
      "All slides and speaker notes",
      "The pictures the slides use",
      "Chart data inside the slides",
    ]) {
      expect(included.textContent).toContain(item);
    }
    const never = within(dialog).getByRole("list", { name: "Never included" });
    for (const item of [
      "This chat and your prompts",
      "Other files in your library",
      "The deck's version history",
    ]) {
      expect(never.textContent).toContain(item);
    }
    expect(within(dialog).getByDisplayValue("Leadership deck")).toBeTruthy();

    await user.click(within(dialog).getAllByRole("radio")[0]!);
    await user.click(publishButton());
    expect(await screen.findByText("Publishing to Finance…")).toBeTruthy();
    await fake.answer({
      status: "published",
      copy: { ...copy, requestId: fake.requests[0]!.requestId, title: "Leadership deck" },
    });
    expect(fake.requests[0]).toMatchObject({
      fileId: deckFile.fileId,
      spaceId: "s-fin",
      title: "Leadership deck",
      expectedScope: scope,
    });
    expect(await screen.findByText("Published to Finance")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Done" }));

    // Under its name, beside "Studio · Only you".
    const note = await within(header).findByTestId("studio-published-note");
    expect(note.textContent).toMatch(/^Published to Finance on \S+ \S+$/);
    await user.click(within(note).getByRole("button", { name: /Published to Finance/ }));
    expect(openDoc).toHaveBeenCalledWith("doc-1");
  });

  it("shows where an earlier publish went, from this computer's record", async () => {
    stubZeke({ spaces: spacesView });
    renderDeck(makeApi([copy]).api);
    const header = screen.getByRole("heading", { name: deckFile.displayName }).closest("header")!;
    const note = await within(header).findByTestId("studio-published-note");
    expect(note.textContent).toContain("Published to Finance on");
  });

  it("offers no publish on an older version, or a version that is not the latest", async () => {
    stubZeke({ spaces: spacesView });
    // The published copies' read is asked for and has answered: still nothing shows.
    const listSettled = async (api: ReturnType<typeof makeApi>["api"]) => {
      await waitFor(() => expect(api.listStudioPublishedCopies).toHaveBeenCalled());
      await act(async () => undefined);
    };
    const olderApi = makeApi([copy]).api;
    const older = renderDeck(olderApi, { versionNumber: 1, historical: 1 });
    expect(screen.getByText("Studio · Version 1, read-only")).toBeTruthy();
    await listSettled(olderApi);
    expect(screen.queryByRole("button", { name: "Publish to a Space" })).toBeNull();
    expect(screen.queryByTestId("studio-published-note")).toBeNull();
    older.unmount();

    const notLatestApi = makeApi([copy]).api;
    renderDeck(notLatestApi, { versionNumber: 1, isLatest: false });
    await listSettled(notLatestApi);
    expect(screen.queryByRole("button", { name: "Publish to a Space" })).toBeNull();
    expect(screen.queryByTestId("studio-published-note")).toBeNull();
  });
});
