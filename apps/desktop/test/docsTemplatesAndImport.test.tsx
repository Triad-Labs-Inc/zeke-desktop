// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createDocArgOf(call: { readonly args: ReadonlyArray<unknown> } | undefined): {
  readonly title?: string;
  readonly seed?: { readonly snapshot?: string };
} {
  const arg = call?.args[2];
  if (typeof arg !== "object" || arg === null) return {};
  const title = "title" in arg && typeof arg.title === "string" ? arg.title : undefined;
  const rawSeed =
    "seed" in arg && typeof arg.seed === "object" && arg.seed !== null ? arg.seed : null;
  const snapshot =
    rawSeed !== null && "snapshot" in rawSeed && typeof rawSeed.snapshot === "string"
      ? rawSeed.snapshot
      : undefined;
  return {
    ...(title === undefined ? {} : { title }),
    ...(snapshot === undefined ? {} : { seed: { snapshot } }),
  };
}

function launchDocs(options: Parameters<typeof stubZeke>[0] = {}) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("owner"),
    channels: channelsView(),
    docs: engineDocs([]),
    ...options,
  });
  render(<App />);
  return zeke;
}

describe("SpacesStart starter templates and import", () => {
  it("shows Doc, Import file, and all six starter template cards when empty and when docs exist", async () => {
    launchDocs({ docs: engineDocs([]) });
    const user = userEvent.setup();
    await openDocsPlace(user);

    const main = await screen.findByRole("main", { name: "Start in Spaces" });
    expect(within(main).getByText("Welcome to Spaces")).toBeTruthy();
    expect(within(main).getByRole("button", { name: "Doc" })).toBeTruthy();
    expect(within(main).getByRole("button", { name: "Import file…" })).toBeTruthy();
    for (const title of [
      "Meeting Notes",
      "Project Brief",
      "Product Spec",
      "SOP Runbook",
      "Weekly Update",
      "1:1 Notes",
    ]) {
      expect(within(main).getByText(title)).toBeTruthy();
    }

    cleanup();

    launchDocs({ docs: engineDocs([fakeDoc("d-1", "Existing doc")]) });
    const user2 = userEvent.setup();
    await openDocsPlace(user2);
    const main2 = await screen.findByRole("main", { name: "Start in Spaces" });
    expect(within(main2).getByText("What are you working on?")).toBeTruthy();
    expect(within(main2).getByRole("button", { name: "Doc" })).toBeTruthy();
    expect(within(main2).getByRole("button", { name: "Import file…" })).toBeTruthy();
    expect(within(main2).getByText("Meeting Notes")).toBeTruthy();
  });

  it("creates a seeded doc from a starter template card and opens it with the title focused", async () => {
    const zeke = launchDocs({ docs: engineDocs([]) });
    const user = userEvent.setup();
    await openDocsPlace(user);

    const main = await screen.findByRole("main", { name: "Start in Spaces" });
    await user.click(within(main).getByRole("button", { name: /Meeting Notes/ }));

    await waitFor(() => expect(zeke.docCalls.some((call) => call.name === "createDoc")).toBe(true));
    const createCall = createDocArgOf(zeke.docCalls.find((call) => call.name === "createDoc"));
    expect(createCall.title).toBe("Meeting Notes");
    expect(typeof createCall.seed?.snapshot).toBe("string");
    expect((createCall.seed?.snapshot ?? "").length).toBeGreaterThan(0);

    const page = await screen.findByRole("main", { name: "Meeting Notes" });
    const titleBox = within(page).getByRole<HTMLTextAreaElement>("textbox", { name: "Title" });
    await waitFor(() => expect(document.activeElement).toBe(titleBox));

    await waitFor(() => {
      const body = page.querySelector(".ProseMirror");
      expect(body?.textContent).toContain("Agenda");
      expect(body?.textContent).toContain("Action Items");
    });
  });
});

describe("Inline starter strip on newly created blank docs", () => {
  it("shows starter strip on a new blank doc and hides it on typing without altering undo history", async () => {
    launchDocs({ docs: engineDocs([]) });
    const user = userEvent.setup();
    await openDocsPlace(user);

    const main = await screen.findByRole("main", { name: "Start in Spaces" });
    await user.click(within(main).getByRole("button", { name: "Doc" }));

    const page = await screen.findByRole("main", { name: "Untitled" });
    const starter = within(page).getByRole("region", { name: "Starter options" });
    expect(within(starter).getByRole("button", { name: "Meeting Notes" })).toBeTruthy();
    expect(within(starter).getByRole("button", { name: "Import file…" })).toBeTruthy();

    const body = await waitFor(() => {
      const el = page.querySelector<HTMLElement>(".ProseMirror");
      if (el === null) throw new Error("Editor body did not mount");
      return el;
    });

    await user.click(body);
    await user.keyboard("Hello");

    await waitFor(() =>
      expect(within(page).queryByRole("region", { name: "Starter options" })).toBeNull(),
    );
    expect(body.textContent).toContain("Hello");

    // Undo should cleanly revert the user's typing to an empty body (no synthetic strip transaction).
    await user.keyboard("{Control>}z{/Control}");
    await waitFor(() => expect(body.textContent).toBe(""));
  });

  it("fills a newly created blank doc when picking a template from the inline strip", async () => {
    const zeke = launchDocs({ docs: engineDocs([]) });
    const user = userEvent.setup();
    await openDocsPlace(user);

    const main = await screen.findByRole("main", { name: "Start in Spaces" });
    await user.click(within(main).getByRole("button", { name: "Doc" }));

    const page = await screen.findByRole("main", { name: "Untitled" });
    await user.click(within(page).getByRole("button", { name: "Project Brief" }));

    await waitFor(() => {
      const body = page.querySelector(".ProseMirror");
      expect(body?.textContent).toContain("Overview");
      expect(body?.textContent).toContain("Milestones");
    });
    expect(within(page).queryByRole("region", { name: "Starter options" })).toBeNull();
    expect(
      zeke.docCalls.some((call) => call.name === "renameDoc" && call.args[3] === "Project Brief"),
    ).toBe(true);
  });
});

describe("Local file import flows", () => {
  it("imports multiple .md, .html, and .txt files from SpacesStart, creates seeded docs, and opens the first", async () => {
    const zeke = launchDocs({
      docs: engineDocs([]),
      pickedImportFiles: {
        files: [
          { name: "Launch Plan.md", extension: ".md", content: "# Launch Plan\n\nShip **v1**." },
          { name: "Notes.html", extension: ".html", content: "<h2>Design</h2><p>Clean UI</p>" },
          { name: "Scratch.txt", extension: ".txt", content: "First line\n\nSecond line" },
        ],
        errors: [],
      },
    });
    const user = userEvent.setup();
    await openDocsPlace(user);

    const main = await screen.findByRole("main", { name: "Start in Spaces" });
    await user.click(within(main).getByRole("button", { name: "Import file…" }));

    await waitFor(() => {
      const creates = zeke.docCalls.filter((call) => call.name === "createDoc");
      expect(creates).toHaveLength(3);
    });
    const creates = zeke.docCalls.filter((call) => call.name === "createDoc");
    expect(creates.map((call) => createDocArgOf(call).title)).toEqual([
      "Launch Plan",
      "Notes",
      "Scratch",
    ]);

    // First imported doc is opened with its converted blocks.
    const page = await screen.findByRole("main", { name: "Launch Plan" });
    await waitFor(() => {
      const body = page.querySelector(".ProseMirror");
      expect(body?.textContent).toContain("Launch Plan");
      expect(body?.textContent).toContain("Ship v1.");
    });
  });

  it("shows an inline error notice and creates no orphan doc when import fails", async () => {
    const zeke = launchDocs({
      docs: engineDocs([]),
      pickedImportFiles: {
        files: [],
        errors: [{ name: "archive.pdf", reason: "unsupported file type." }],
      },
    });
    const user = userEvent.setup();
    await openDocsPlace(user);

    const main = await screen.findByRole("main", { name: "Start in Spaces" });
    await user.click(within(main).getByRole("button", { name: "Import file…" }));

    expect(
      await within(main).findByText('Could not import "archive.pdf": unsupported file type.'),
    ).toBeTruthy();
    expect(zeke.docCalls.filter((call) => call.name === "createDoc")).toHaveLength(0);
  });

  it("supports New from template and Import file from the sidebar Personal menu and Doc options", async () => {
    const zeke = launchDocs({
      docs: engineDocs([fakeDoc("d-1", "Existing")]),
      pickedImportFiles: {
        files: [{ name: "Imported.md", extension: ".md", content: "# Hello" }],
        errors: [],
      },
    });
    const user = userEvent.setup();
    const nav = await openDocsPlace(user);

    // Sidebar Personal '+' menu has New from template… and Import file…
    await user.click(within(nav).getByRole("button", { name: "Add to Personal" }));
    const templateItem = await screen.findByRole("menuitem", { name: "New from template…" });
    expect(screen.getByRole("menuitem", { name: "Import file…" })).toBeTruthy();

    await user.click(templateItem);
    const dialog = await screen.findByRole("dialog", { name: "Start from a template" });
    await user.click(within(dialog).getByRole("button", { name: /Weekly Update/ }));

    await screen.findByRole("main", { name: "Weekly Update" });
    expect(
      zeke.docCalls.some(
        (call) => call.name === "createDoc" && createDocArgOf(call).title === "Weekly Update",
      ),
    ).toBe(true);

    // Doc options menu has Import file… for editors
    const openPage = await screen.findByRole("main", { name: "Weekly Update" });
    await user.click(within(openPage).getByRole("button", { name: "Doc options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import file…" }));

    await screen.findByRole("main", { name: "Imported" });
    expect(zeke.docCalls.some((call) => call.name === "pickImportFiles")).toBe(true);
    expect(
      zeke.docCalls.some(
        (call) => call.name === "createDoc" && createDocArgOf(call).title === "Imported",
      ),
    ).toBe(true);
    expect(docsNav()).toBeTruthy();
    expect(adaAccount.id).toBe("ada-id");
    expect(engineId).toBe("w-engine");
  });
});
