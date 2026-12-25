// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioProjectCodebase, StudioScope } from "@zeke/shared";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSettings } from "../src/renderer/components/studio-settings.tsx";
import { StudioAttachCodebaseDrawer } from "../src/renderer/components/studio/studio-attach-codebase-drawer.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioZekeApi } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";
const sectionName = "Copy private files into new worktrees?";
const alwaysName = "Always do this for repos I link";

const repoOf = (
  name: string,
  rest: Partial<StudioProjectCodebase> = {},
): StudioProjectCodebase => ({
  codebaseId: `cb-${name}`,
  projectId: null,
  name,
  rootPath: `/Users/ada/Code/${name}`,
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: `/Users/ada/Code/${name}/.git`,
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: now,
  createdAt: now,
  updatedAt: now,
  ...rest,
});

const foundOf = (
  files: ReadonlyArray<string>,
  rest: Partial<StudioPrivateFilesFound> = {},
): StudioPrivateFilesFound => ({
  source: "env_files",
  files,
  refused: [],
  isComplete: true,
  ...rest,
});

const envFiles = [".env", "apps/web/.env.local"];

const setUp = async (options: {
  readonly found: StudioPrivateFilesFound;
  readonly codebases?: ReadonlyArray<StudioProjectCodebase>;
  readonly always?: boolean;
  readonly handlers?: Partial<StudioZekeApi>;
}) => {
  const codebases = options.codebases ?? [];
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      codebases,
      settings: { titleModel: "auto", copyPrivateFiles: options.always ?? false },
    },
    studioHandlers: {
      findStudioPrivateFiles: async () => ({ ok: true, data: options.found }),
      updateStudioProjectCodebase: async (request) => ({
        ok: true,
        data: {
          ...codebases.find((repo) => repo.codebaseId === request.codebaseId)!,
          privateFiles: request.privateFiles ?? null,
        },
      }),
      ...options.handlers,
    },
  });
  studioStore.getState().actions.setScope(scope);
  await act(() => studioStore.getState().actions.loadSnapshot());
  const callsTo = (name: string) =>
    zeke.studioCalls.filter((call) => call.name === name).map((call) => call.args[0]);
  return { user: userEvent.setup(), callsTo };
};

const openAttach = () => {
  const { codebaseId: _id, ...folder } = repoOf("launch-site");
  const onClose = vi.fn<() => void>();
  render(
    <StudioAttachCodebaseDrawer
      projectId={null}
      projectName="Spring launch"
      target={{ kind: "attach", folder }}
      onClose={onClose}
    />,
  );
  return onClose;
};

const openConfigure = (codebase: StudioProjectCodebase) => {
  const onClose = vi.fn<() => void>();
  render(
    <StudioAttachCodebaseDrawer
      projectId={null}
      projectName="Spring launch"
      target={{ kind: "configure", codebase }}
      onClose={onClose}
    />,
  );
  return onClose;
};

const isOff = (name: string): boolean =>
  screen.getByRole<HTMLButtonElement>("button", { name }).disabled;

const isTicked = (name: string): boolean =>
  screen.getByRole("checkbox", { name }).getAttribute("aria-checked") === "true";

describe("Attach drawer: private files", () => {
  it("asks once with a tick per file, and leaves the setting off", async () => {
    const { user, callsTo } = await setUp({ found: foundOf(envFiles) });
    const onClose = openAttach();
    const section = await screen.findByRole("region", { name: sectionName });
    expect(section.closest(".ph-no-capture")).not.toBeNull();
    expect(within(section).getByText(/agents working there can read them/)).toBeTruthy();
    expect(envFiles.map(isTicked)).toEqual([true, true]);
    expect(isTicked(alwaysName)).toBe(false);
    expect(callsTo("findStudioPrivateFiles")[0]).toMatchObject({
      rootPath: "/Users/ada/Code/launch-site",
    });

    await user.click(screen.getByRole("checkbox", { name: "apps/web/.env.local" }));
    await user.click(screen.getByRole("button", { name: "Trust & attach" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(callsTo("attachStudioProjectCodebase")[0]).toMatchObject({
      privateFiles: { files: [".env"], skipped: ["apps/web/.env.local"], addsNew: false },
    });
    expect(callsTo("updateStudioSettings")).toEqual([]);
  });

  it("saves Always as the setting itself, once the repo is attached", async () => {
    const { user, callsTo } = await setUp({ found: foundOf(envFiles) });
    const onClose = openAttach();
    await user.click(await screen.findByRole("checkbox", { name: alwaysName }));
    expect(callsTo("updateStudioSettings")).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Trust & attach" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(callsTo("attachStudioProjectCodebase")[0]).toMatchObject({
      privateFiles: { files: envFiles, skipped: [], addsNew: true },
    });
    expect(callsTo("updateStudioSettings")).toEqual([
      expect.objectContaining({ copyPrivateFiles: true }),
    ]);
  });

  it("stays busy until Always is saved too, and tries only that again when it fails", async () => {
    const answers: Array<(isSaved: boolean) => void> = [];
    const { user, callsTo } = await setUp({
      found: foundOf(envFiles),
      handlers: {
        updateStudioSettings: (request) =>
          new Promise((resolve) => {
            answers.push((isSaved) =>
              resolve(
                isSaved
                  ? { ok: true, data: { titleModel: "auto", copyPrivateFiles: true } }
                  : { ok: false, error: "storage_error", message: "The disk is full." },
              ),
            );
            expect(request.copyPrivateFiles).toBe(true);
          }),
      },
    });
    const onClose = openAttach();
    await user.click(await screen.findByRole("checkbox", { name: alwaysName }));
    await user.click(screen.getByRole("button", { name: "Trust & attach" }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect([isOff("Trust & attach"), isOff("Cancel")]).toEqual([true, true]);

    await act(async () => answers[0]?.(false));
    expect(screen.getByRole("alert").textContent).toContain(
      "launch-site is attached, but Zeke couldn't save",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(isOff("Close")).toBe(false);
    // What the folder was attached with can't change here any more.
    expect(isOff("Change…")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]?.(true));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(callsTo("attachStudioProjectCodebase")).toHaveLength(1);
  });

  it("changes nothing when attaching fails", async () => {
    const { user, callsTo } = await setUp({
      found: foundOf(envFiles),
      handlers: {
        attachStudioProjectCodebase: async () => ({
          ok: false,
          error: "invalid_request",
          message: "That folder is already attached to this project.",
        }),
      },
    });
    const onClose = openAttach();
    await user.click(await screen.findByRole("checkbox", { name: alwaysName }));
    await user.click(screen.getByRole("button", { name: "Trust & attach" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already attached");
    expect(onClose).not.toHaveBeenCalled();
    expect(callsTo("updateStudioSettings")).toEqual([]);
  });

  it("shows the repo's own list instead of asking", async () => {
    const { user, callsTo } = await setUp({
      found: foundOf([".env", "certs/key.pem"], { source: "worktreeinclude" }),
    });
    openAttach();
    const section = await screen.findByRole("region", {
      name: "Private files for new worktrees",
    });
    expect(section.textContent).toContain(".worktreeinclude");
    expect(within(section).getByText("certs/key.pem")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Trust & attach" }));
    await waitFor(() =>
      expect(callsTo("attachStudioProjectCodebase")[0]).toMatchObject({
        privateFiles: { files: [".env", "certs/key.pem"], skipped: [], addsNew: false },
      }),
    );
  });

  it("shows no section with nothing to copy, and waits for the search before attaching", async () => {
    const searches: Array<(found: StudioPrivateFilesFound) => void> = [];
    const { user, callsTo } = await setUp({
      found: foundOf([]),
      handlers: {
        findStudioPrivateFiles: () =>
          new Promise((resolve) => {
            searches.push((data) => resolve({ ok: true, data }));
          }),
      },
    });
    openAttach();
    const attach = screen.getByRole<HTMLButtonElement>("button", { name: "Trust & attach" });
    expect(attach.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Looking for private files…");
    await act(async () => searches[0]?.(foundOf([])));
    expect(attach.disabled).toBe(false);
    expect(screen.queryByText(/private files/i)).toBeNull();
    await user.click(attach);
    await waitFor(() => expect(callsTo("attachStudioProjectCodebase")).toHaveLength(1));
    expect(callsTo("attachStudioProjectCodebase")[0]).not.toHaveProperty("privateFiles");
  });

  it("leaves an older repo unticked and undecided until the person ticks something", async () => {
    const older = repoOf("older");
    const { user, callsTo } = await setUp({ found: foundOf(envFiles), codebases: [older] });
    const onClose = openConfigure(older);
    await screen.findByRole("region", { name: sectionName });
    expect(envFiles.map(isTicked)).toEqual([false, false]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(callsTo("updateStudioProjectCodebase")[0]).not.toHaveProperty("privateFiles");

    await user.click(screen.getByRole("checkbox", { name: ".env" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(callsTo("updateStudioProjectCodebase")[1]).toMatchObject({
      privateFiles: { files: [".env"], skipped: ["apps/web/.env.local"], addsNew: false },
    });
  });

  it("decides about each new .worktreeinclude file only when the person does", async () => {
    const listed = repoOf("listed", {
      privateFiles: { files: [".env"], skipped: [], addsNew: false },
    });
    const { user, callsTo } = await setUp({
      found: foundOf([".env", "a.pem", "b.pem", "c.pem"], { source: "worktreeinclude" }),
      codebases: [listed],
    });
    const onClose = openConfigure(listed);
    expect(await screen.findByRole("button", { name: "Allow a.pem" })).toBeTruthy();
    // Changing something else says nothing about them.
    await user.type(screen.getByRole("textbox", { name: "Setup command" }), "make");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(callsTo("updateStudioProjectCodebase")[0]).not.toHaveProperty("privateFiles");

    await user.click(screen.getByRole("button", { name: "Allow a.pem" }));
    await user.click(screen.getByRole("button", { name: "Don't copy b.pem" }));
    expect(isTicked("a.pem")).toBe(true);
    expect(isTicked("b.pem")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(callsTo("updateStudioProjectCodebase")[1]).toMatchObject({
      privateFiles: { files: [".env", "a.pem"], skipped: ["b.pem"], addsNew: false },
    });
  });

  it("says when a repo doesn't follow Always, and saves the box as touched", async () => {
    const apart = repoOf("apart", {
      privateFiles: { files: [".env"], skipped: [], addsNew: false },
    });
    const { user, callsTo } = await setUp({
      found: foundOf(envFiles),
      codebases: [apart],
      always: true,
    });
    const onClose = openConfigure(apart);
    expect(await screen.findByText(/This repo keeps its own choice/)).toBeTruthy();
    expect(envFiles.map(isTicked)).toEqual([true, false]);

    // Off and on again is a touch, though the box ends as it began.
    const always = screen.getByRole("checkbox", { name: alwaysName });
    await user.click(always);
    await user.click(always);
    expect(screen.queryByText(/keeps its own choice/)).toBeNull();
    expect(envFiles.map(isTicked)).toEqual([true, true]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(callsTo("updateStudioProjectCodebase")[0]).toMatchObject({
      privateFiles: { files: envFiles, skipped: [], addsNew: true },
    });
    expect(callsTo("updateStudioSettings")).toEqual([]);
  });

  it("lets a repo follow Always in one step, and shows in Settings when it doesn't", async () => {
    const apart = repoOf("apart", {
      privateFiles: { files: [".env"], skipped: [], addsNew: false },
    });
    const { user, callsTo } = await setUp({
      found: foundOf(envFiles),
      codebases: [apart],
      always: true,
    });
    render(<StudioSettings />);
    expect(await screen.findByText("Copies .env · keeps its own choice")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Change apart" }));
    await user.click(await screen.findByRole("button", { name: "Copy new ones here too" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callsTo("updateStudioProjectCodebase")[0]).toMatchObject({
        privateFiles: { addsNew: true },
      }),
    );
  });

  it("says so when every private file there is can't be copied", async () => {
    await setUp({ found: foundOf([], { refused: [".env"] }) });
    openAttach();
    const section = await screen.findByRole("region", { name: "Private files for new worktrees" });
    expect(section.textContent).toContain("Can’t be copied");
    expect(section.textContent).toContain(".env");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("keeps a repo's own choice with the setting on, and a missing file's place in it", async () => {
    const chosen = repoOf("chosen", {
      privateFiles: { files: [".env", ".env.gone"], skipped: [], addsNew: false },
    });
    const { user, callsTo } = await setUp({
      found: foundOf(envFiles),
      codebases: [chosen],
      always: true,
    });
    openConfigure(chosen);
    await screen.findByRole("region", { name: sectionName });
    expect(envFiles.map(isTicked)).toEqual([true, false]);
    expect(isTicked(alwaysName)).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "apps/web/.env.local" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callsTo("updateStudioProjectCodebase")[0]).toMatchObject({
        privateFiles: { files: [...envFiles, ".env.gone"], skipped: [], addsNew: false },
      }),
    );
  });
});

describe("Settings › Studio: new worktrees", () => {
  it("turns copying on, and has no part for linked repos without any", async () => {
    const { user, callsTo } = await setUp({ found: foundOf([]) });
    render(<StudioSettings />);
    const toggle = screen.getByRole("switch", { name: "Always copy private files" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("region", { name: "Linked repos" })).toBeNull();
    await user.click(toggle);
    await waitFor(() =>
      expect(callsTo("updateStudioSettings")).toEqual([
        expect.objectContaining({ copyPrivateFiles: true }),
      ]),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("looks through no folder again after Detach, and only through its own after Save", async () => {
    const { user, callsTo } = await setUp({
      found: foundOf(envFiles),
      codebases: [repoOf("one"), repoOf("two"), repoOf("three")],
    });
    render(<StudioSettings />);
    await waitFor(() => expect(screen.getAllByText("Copies nothing yet")).toHaveLength(3));
    const searched = () =>
      callsTo("findStudioPrivateFiles").map((request) => JSON.stringify(request));
    expect(searched()).toHaveLength(3);

    await user.click(screen.getByRole("button", { name: "Change two" }));
    await user.click(await screen.findByRole("checkbox", { name: ".env" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(searched()).toHaveLength(5));
    expect(
      searched()
        .slice(3)
        .every((request) => request.includes("cb-two")),
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: "Change one" }));
    await screen.findByRole("checkbox", { name: ".env" });
    expect(searched()).toHaveLength(6);
    await user.click(screen.getByRole("button", { name: "Detach" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Change one" })).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
    // Long enough for a search that shouldn't start.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(searched()).toHaveLength(6);
  });

  it("says what each linked repo copies, and Change opens its drawer", async () => {
    const codebases = [
      repoOf("triad-site", { privateFiles: { files: [".env"], skipped: [], addsNew: false } }),
      repoOf("launch-site", { privateFiles: { files: envFiles, skipped: [], addsNew: false } }),
      repoOf("zeke-web", { privateFiles: { files: [".env"], skipped: [], addsNew: false } }),
      repoOf("older"),
      repoOf("nothing"),
      repoOf("gone"),
      repoOf("notes", { isGitRepo: false, defaultMode: "folder" }),
    ];
    const answers: Readonly<Record<string, StudioPrivateFilesFound>> = {
      "cb-triad-site": foundOf([".env"]),
      "cb-launch-site": foundOf(envFiles),
      "cb-zeke-web": foundOf([".env", "certs/key.pem"], { source: "worktreeinclude" }),
      "cb-older": foundOf([".env"]),
      "cb-nothing": foundOf([]),
    };
    const { user, callsTo } = await setUp({
      found: foundOf([]),
      codebases,
      handlers: {
        findStudioPrivateFiles: async (request) => {
          const data = "codebaseId" in request ? answers[request.codebaseId] : undefined;
          return data === undefined
            ? { ok: false, error: "invalid_state", message: "That folder can no longer be found." }
            : { ok: true, data };
        },
      },
    });
    render(<StudioSettings />);
    const linked = await screen.findByRole("region", { name: "Linked repos" });
    expect(await within(linked).findByText("Copies .env")).toBeTruthy();
    expect(await within(linked).findByText("Copies .env and apps/web/.env.local")).toBeTruthy();
    expect(
      await within(linked).findByText(
        "Follows the .worktreeinclude file in the repo · 1 file waiting for your OK",
      ),
    ).toBeTruthy();
    expect(await within(linked).findByText("Copies nothing yet")).toBeTruthy();
    expect(await within(linked).findByText("No private files found")).toBeTruthy();
    expect(
      await within(linked).findByText("Couldn't look for private files in this folder"),
    ).toBeTruthy();
    expect(within(linked).queryByText("notes")).toBeNull();
    expect(within(linked).getByText("Copies .env").closest(".ph-no-capture")).not.toBeNull();

    await user.click(within(linked).getByRole("button", { name: "Change zeke-web" }));
    const drawer = await screen.findByRole("dialog", { name: "zeke-web" });
    await user.click(await within(drawer).findByRole("button", { name: "Allow certs/key.pem" }));
    // The buttons went; the tick that replaced them has the focus.
    expect(document.activeElement).toBe(
      within(drawer).getByRole("checkbox", { name: "certs/key.pem" }),
    );
    await user.click(within(drawer).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(callsTo("updateStudioProjectCodebase")[0]).toMatchObject({
        codebaseId: "cb-zeke-web",
        privateFiles: { files: [".env", "certs/key.pem"], skipped: [], addsNew: false },
      }),
    );
    expect(
      await within(linked).findByText("Follows the .worktreeinclude file in the repo"),
    ).toBeTruthy();
  });
});
