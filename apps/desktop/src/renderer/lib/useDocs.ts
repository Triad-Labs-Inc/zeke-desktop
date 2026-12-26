import type { DocKind, DocsViewEncoded } from "@zeke/shared";
import { useState } from "react";
import type { CreatableDocKind } from "../../desktopDocKinds.ts";
import type { DocEncoded, DocsAnswer, DocSeedEncoded } from "../../docsIpc.ts";
import type { DocPlace, PlacedRef, PlaceLists } from "./arrangedPlaces.ts";
import {
  convertImportFile,
  convertTemplateToSeed,
  docTitleFromFilename,
  formatImportErrors,
} from "./docImport.ts";
import { type DocTemplateId, findDocTemplate } from "./docTemplates.ts";
import type { Dragged, DropSpot } from "./dropRules.ts";
import { savedCopyNotices } from "./savedCopyNotices.ts";
import { type AddedFilesController, useAddedFiles } from "./useAddedFiles.ts";
import { useArranging } from "./useArranging.ts";
import { useMainProcessView } from "./useMainProcessView.ts";
import { type SpacesController, type SpacesPage, useSpaces } from "./useSpaces.ts";
import { type AccountWorkspace, entryKey } from "./workspaces.ts";

/** The docs of one workspace, as the main process keeps them. */
export type WorkspaceDocs = NonNullable<DocsViewEncoded["workspace"]>;

/** Shown when the main process does not answer a docs call at all. */
const noAnswer = "Zeke could not do that. Try again.";

/**
 * How an action reports a failure. With `showsOwnError` (a dialog, the
 * notes' Docs tab) the caller shows the sentence it answers; otherwise the
 * sidebar's `notice` does.
 */
export interface DocsActionOptions {
  readonly showsOwnError?: boolean;
}

/** Where a newly created or imported doc should live. */
export interface DocCreateTarget {
  readonly folderId?: string | null;
  readonly spaceId?: string | null;
}

/** A failed action's sentence, or `null` once it is done. */
type ActionError = string | null;

export interface DocsController {
  /** The docs of the workspace on screen; `undefined` until the main process has them. */
  readonly workspace: WorkspaceDocs | undefined;
  /** Why the last action failed, plainly, or `null`. The next action clears it. */
  readonly notice: string | null;
  /** The doc open in Docs, in the workspace on screen. */
  readonly openDocId: string | null;
  /**
   * Bumped for a doc just created, so its page puts the caret in its
   * title once it opens; `null` otherwise.
   */
  readonly titleFocus: { readonly docId: string; readonly request: number } | null;
  /**
   * Bumped by `openComment`, so the doc's page opens its comments with
   * that comment selected and in view, once they load; `null` otherwise.
   */
  readonly commentFocus: CommentFocus | null;
  /**
   * Bumped by every `open`, even of the doc already open, so a doc page
   * whose session ended (access ended, deleted, failed to open) can open
   * it again; a page whose doc is live ignores it.
   */
  readonly openRequest: number;
  /** Opens a doc in Docs (closing the one open), or none. */
  readonly open: (docId: string | null) => void;
  /** Opens a doc from a card on the whiteboard open now, which Back then returns to. */
  readonly openFromBoard: (docId: string) => void;
  /** Goes back to the whiteboard the open doc was opened from; `null` when it was not. */
  readonly backToBoard: (() => void) | null;
  /** The workspace's Spaces and the homes opened (`useSpaces`). */
  readonly spaces: SpacesController;
  /**
   * What the main column shows with no doc open: a home, Shared with me,
   * or `null` for the Spaces page.
   */
  readonly spacesPage: SpacesPage | null;
  /**
   * Shows a home or Shared with me, or with `null` the Spaces page,
   * closing the doc open.
   */
  readonly showSpaces: (page: SpacesPage | null) => void;
  /** The Space whose Members dialog (board A5) is open, or `null`. */
  readonly spaceMembersOf: string | null;
  /** Opens a Space's Members dialog, or with `null` closes it. */
  readonly showSpaceMembers: (spaceId: string | null) => void;
  /** Whether New Space (board 15) is open. */
  readonly createSpaceOpen: boolean;
  /** The name New Space opened with, for the person to type over; `""` for none. */
  readonly createSpaceName: string;
  readonly setCreateSpaceOpen: (open: boolean, suggestedName?: string) => void;
  /** Opens a doc in Docs with comment `commentId` selected (an Inbox doc comment). */
  readonly openComment: (docId: string, commentId: string) => void;
  /**
   * Drops `commentFocus` once its page has handled request `request`, so
   * opening the doc again later never shows that comment again.
   */
  readonly clearCommentFocus: (request: number) => void;
  /** A new document of `kind` in Personal, optionally in a folder, opened with its title focused. */
  readonly createDoc: (
    folderId?: string | null,
    kind?: CreatableDocKind,
    options?: DocsActionOptions & {
      readonly title?: string;
      readonly seed?: DocSeedEncoded;
    },
  ) => Promise<ActionError>;
  /**
   * A new document in a Space, opened at once: "Untitled doc" with its
   * title selected, or with `kind: "sheets"` "Untitled sheet"; in the
   * Space's folder `folderId` when given. Its sentence when it fails is the
   * caller's to show.
   */
  readonly createSpaceDoc: (
    spaceId: string,
    kind?: CreatableDocKind,
    folderId?: string | null,
    options?: { readonly title?: string; readonly seed?: DocSeedEncoded },
  ) => Promise<ActionError>;
  /** Creates a Private or Space doc seeded with one of the built-in starter templates. */
  readonly createDocFromTemplate: (
    templateId: DocTemplateId,
    target?: DocCreateTarget,
    options?: DocsActionOptions,
  ) => Promise<ActionError>;
  /**
   * Opens the native file picker for `.md`, `.html`, and `.txt` files, converts
   * each selected file into a Yjs seed, creates the new docs, and opens the first.
   */
  readonly importFiles: (
    target?: DocCreateTarget,
    options?: DocsActionOptions,
  ) => Promise<ActionError>;
  /**
   * The id of a blank prose doc created during this session (without a seed),
   * so its page can show the dismissible inline starter strip.
   */
  readonly freshBlankDocId: string | null;
  /**
   * The kind of a doc: as the list says, or as its create answered while
   * the list does not hold it yet; `undefined` when neither knows it.
   */
  readonly kindOf: (docId: string) => DocKind | undefined;
  /** Whether a `createDoc` or `createSpaceDoc` is on its way: New waits for it. */
  readonly creating: boolean;
  readonly renameDoc: (
    docId: string,
    title: string,
    options?: DocsActionOptions,
  ) => Promise<ActionError>;
  /** The docs, folders and Spaces on screen, with every move not answered yet in its place. */
  readonly lists: PlaceLists;
  /**
   * Puts a doc or a folder in a spot of its own home, or a Space in the
   * list, at once (`useArranging`); why not is also the sidebar's `notice`.
   */
  readonly arrange: (dragged: Dragged, spot: DropSpot) => Promise<ActionError>;
  /**
   * Moves a doc of the person's own into another home (boards A6a, A6b), a
   * Space where they can edit or Personal, right after `after` there. Its
   * sentence is the caller's to show, who has asked first if it must;
   * `atOnce` shows it there before the server answers.
   */
  readonly moveDocHome: (
    docId: string,
    to: DocPlace,
    after?: PlacedRef | null,
    options?: { readonly atOnce?: boolean },
  ) => Promise<ActionError>;
  /** Files of the computer on their way in, and those not added (`useAddedFiles`). */
  readonly added: AddedFilesController;
  /** Shows `sentence` as the sidebar's `notice` until the next action, or clears it. */
  readonly showNotice: (sentence: string | null) => void;
  readonly deleteDoc: (docId: string, options?: DocsActionOptions) => Promise<ActionError>;
  readonly createFolder: (name: string, options?: DocsActionOptions) => Promise<ActionError>;
  readonly renameFolder: (
    folderId: string,
    name: string,
    options?: DocsActionOptions,
  ) => Promise<ActionError>;
  /** Deletes a folder; its docs move to the top of Personal. */
  readonly deleteFolder: (folderId: string, options?: DocsActionOptions) => Promise<ActionError>;
  /** Saves the edits the doc's room never stored as a new doc in Personal, and opens it. */
  readonly saveUnsentCopy: (docId: string, title: string) => Promise<boolean>;
  readonly discardUnsent: (docId: string) => Promise<boolean>;
  /**
   * A new private whiteboard holding `update`, the whole of board `docId`:
   * its id, or why not, which the caller shows.
   */
  readonly duplicateWhiteboard: (board: {
    readonly docId: string;
    readonly title: string;
    readonly update: Uint8Array;
  }) => Promise<
    { readonly ok: true; readonly docId: string } | { readonly ok: false; readonly error: string }
  >;
  /** Reads the workspace's docs again (Try again). */
  readonly reload: () => void;
}

/** A comment to show once its doc's page opens (see `DocsController.commentFocus`). */
export interface CommentFocus {
  readonly docId: string;
  readonly commentId: string;
  readonly request: number;
}

const getDocs = () => window.zeke.docs();
const onDocsChanged = (listener: (view: DocsViewEncoded) => void) =>
  window.zeke.onDocsChanged(listener);

/**
 * The view's docs only when they are about `entry`, the workspace on
 * screen: a view the main process has not replaced yet never shows
 * another workspace's docs.
 */
function docsOf(
  view: DocsViewEncoded | undefined,
  entry: AccountWorkspace | undefined,
): WorkspaceDocs | undefined {
  const shown = view?.workspace ?? undefined;
  return shown !== undefined &&
    entry !== undefined &&
    shown.accountId === entry.accountId &&
    shown.workspaceId === entry.workspace.id
    ? shown
    : undefined;
}

type Answer<A> =
  | { readonly ok: true; readonly value: A; readonly key: string }
  | { readonly ok: false; readonly error: string };

/** Which doc is open in workspace `key`; `null` drops the entry. */
const withOpen = (
  open: Readonly<Record<string, string>>,
  key: string,
  docId: string | null,
): Readonly<Record<string, string>> => {
  if (docId !== null) {
    return { ...open, [key]: docId };
  }
  const { [key]: _closed, ...rest } = open;
  return rest;
};

/** `spaces` with `shown` in place of the Spaces main holds. */
const withSpacesShown = (
  spaces: SpacesController,
  held: NonNullable<SpacesController["workspace"]>,
  shown: PlaceLists["spaces"],
): SpacesController => ({
  ...spaces,
  workspace: { ...held, spaces: shown },
  summaryOf: (spaceId) => shown.find((space) => space.id === spaceId),
});

interface DocsState {
  /** The workspace `notice` is about; another workspace starts without one. */
  readonly key: string | null;
  readonly notice: string | null;
  /**
   * The doc open in each workspace, kept while the person is elsewhere:
   * one entry per workspace visited this run, dropped once none is open.
   */
  readonly open: Readonly<Record<string, string>>;
  /** The Spaces page of each workspace visited this run, while no doc covers it. */
  readonly spacesPages: Readonly<Record<string, SpacesPage>>;
  readonly titleFocus: DocsController["titleFocus"];
  readonly commentFocus: CommentFocus | null;
  readonly openRequest: number;
  /** How many `createDoc` calls are on their way. */
  readonly creating: number;
  /** The kinds of the docs created this run, for one opened before the list holds it. */
  readonly createdKinds: Readonly<Record<string, DocKind>>;
  readonly createSpaceOpen: boolean;
  readonly createSpaceName: string;
  readonly spaceMembersOf: string | null;
  /** The doc last opened from a whiteboard's card, and that board. */
  readonly fromBoard: { readonly docId: string; readonly boardId: string } | null;
  /** The most recently created unseeded blank prose doc id for this workspace. */
  readonly freshBlankDocId: string | null;
}

/**
 * The workspace's docs (see `useMainProcessView`; the main process loads
 * them for the selected workspace by itself and keeps them live), which
 * doc is open in Docs, and the actions on them. An action answers a calm
 * sentence when it fails, kept in `notice`; the main process pushes the
 * changed list itself, so nothing here copies an answer into the list.
 */
export function useDocs(entry: AccountWorkspace | undefined): DocsController {
  const { view } = useMainProcessView("docs", getDocs, onDocsChanged);
  const heldSpaces = useSpaces(entry);
  const key = entry === undefined ? null : entryKey(entry);
  const [state, setState] = useState<DocsState>({
    key,
    notice: null,
    open: {},
    spacesPages: {},
    titleFocus: null,
    commentFocus: null,
    openRequest: 0,
    creating: 0,
    createdKinds: {},
    createSpaceOpen: false,
    createSpaceName: "",
    spaceMembersOf: null,
    fromBoard: null,
    freshBlankDocId: null,
  });
  // Another workspace: its own notice, React's way to follow a value without an effect.
  if (state.key !== key) {
    setState((previous) => ({
      ...previous,
      key,
      notice: null,
      titleFocus: null,
      commentFocus: null,
      createSpaceOpen: false,
      spaceMembersOf: null,
      fromBoard: null,
      freshBlankDocId: null,
    }));
  }
  /** The notice of workspace `about`: dropped once another workspace is on screen. */
  const setNotice = (about: string, notice: string | null) =>
    setState((previous) =>
      previous.key !== about || previous.notice === notice ? previous : { ...previous, notice },
    );
  const openIn = (workspaceKey: string, docId: string | null) =>
    setState((previous) =>
      (previous.open[workspaceKey] ?? null) === docId
        ? previous
        : { ...previous, open: withOpen(previous.open, workspaceKey, docId) },
    );

  /**
   * Runs one call for the workspace on screen: its value, or the sentence
   * that says why not (also the sidebar's notice, unless `showsOwnError`).
   */
  const run = async <A>(
    call: (accountId: string, workspaceId: string) => Promise<DocsAnswer<A>>,
    { showsOwnError = false }: DocsActionOptions = {},
  ): Promise<Answer<A>> => {
    if (entry === undefined || key === null) {
      return { ok: false, error: noAnswer };
    }
    setNotice(key, null);
    let error = noAnswer;
    try {
      const answer = await call(entry.accountId, entry.workspace.id);
      if (answer.status === "done") {
        return { ok: true, value: answer.value, key };
      }
      error = answer.message;
    } catch (cause) {
      console.error("A docs call failed", cause);
    }
    if (!showsOwnError) {
      setNotice(key, error);
    }
    return { ok: false, error };
  };
  /** `run` for an action whose value nothing reads: its sentence, or `null` once done. */
  const act = async <A>(
    call: (accountId: string, workspaceId: string) => Promise<DocsAnswer<A>>,
    options?: DocsActionOptions,
  ): Promise<ActionError> => {
    const answer = await run(call, options);
    return answer.ok ? null : answer.error;
  };
  /** `run` for a call that makes a doc, which then opens with its title focused. */
  const createAndOpen = async (
    call: (accountId: string, workspaceId: string) => Promise<DocsAnswer<DocEncoded>>,
    options?: DocsActionOptions & { readonly isBlankProse?: boolean },
  ): Promise<ActionError> => {
    setState((previous) => ({ ...previous, creating: previous.creating + 1 }));
    const created = await run(call, options);
    setState((previous) => {
      const creating = previous.creating - 1;
      if (!created.ok) {
        return { ...previous, creating };
      }
      const docId = created.value.id;
      return {
        ...previous,
        creating,
        createdKinds: { ...previous.createdKinds, [docId]: created.value.kind ?? "doc" },
        open: withOpen(previous.open, created.key, docId),
        titleFocus: { docId, request: (previous.titleFocus?.request ?? 0) + 1 },
        freshBlankDocId: options?.isBlankProse ? docId : null,
      };
    });
    return created.ok ? null : created.error;
  };
  const openDocId = key === null ? null : (state.open[key] ?? null);
  const added = useAddedFiles(entry, openDocId);
  const { fromBoard } = state;
  const cameFrom =
    state.key === key && fromBoard !== null && fromBoard.docId === openDocId
      ? fromBoard.boardId
      : null;
  const openDoc = (docId: string | null, boardId: string | null) => {
    if (key === null) {
      return;
    }
    openIn(key, docId);
    setState((previous) => ({
      ...previous,
      openRequest: previous.openRequest + 1,
      fromBoard: docId === null || boardId === null ? null : { docId, boardId },
    }));
  };
  const spacesPage = key === null ? null : (state.spacesPages[key] ?? null);
  const held = docsOf(view, entry);
  const heldLists: PlaceLists = {
    docs: held?.docs ?? [],
    folders: held?.folders ?? [],
    spaces: heldSpaces.workspace?.spaces ?? [],
  };
  const { lists, arrange, moveHome } = useArranging({
    entry,
    lists: heldLists,
    report: setNotice,
  });
  const workspace =
    held === undefined || lists === heldLists
      ? held
      : { ...held, docs: lists.docs, folders: lists.folders };
  const spaces =
    heldSpaces.workspace === undefined || lists === heldLists
      ? heldSpaces
      : withSpacesShown(heldSpaces, heldSpaces.workspace, lists.spaces);

  return {
    workspace,
    notice: state.key === key ? state.notice : null,
    openDocId,
    titleFocus: state.key === key ? state.titleFocus : null,
    commentFocus: state.key === key ? state.commentFocus : null,
    openRequest: state.openRequest,
    open: (docId) => openDoc(docId, null),
    openFromBoard: (docId) => openDoc(docId, openDocId),
    backToBoard: cameFrom === null ? null : () => openDoc(cameFrom, null),
    spaces,
    spacesPage,
    spaceMembersOf: state.key === key ? state.spaceMembersOf : null,
    showSpaceMembers: (spaceId) =>
      setState((previous) =>
        previous.spaceMembersOf === spaceId ? previous : { ...previous, spaceMembersOf: spaceId },
      ),
    createSpaceOpen: state.createSpaceOpen,
    createSpaceName: state.createSpaceName,
    setCreateSpaceOpen: (open, suggestedName = "") =>
      setState((previous) =>
        previous.createSpaceOpen === open
          ? previous
          : { ...previous, createSpaceOpen: open, createSpaceName: suggestedName },
      ),
    showSpaces: (page) => {
      if (key === null) {
        return;
      }
      setState((previous) => {
        const { [key]: _shown, ...rest } = previous.spacesPages;
        return {
          ...previous,
          open: withOpen(previous.open, key, null),
          // Chosen again, it still closes the sidebar folded over it; not one
          // of a workspace selected meanwhile, when an answer came late.
          openRequest: previous.openRequest + (previous.key === key ? 1 : 0),
          spacesPages: page === null ? rest : { ...rest, [key]: page },
        };
      });
    },
    openComment: (docId, commentId) => {
      if (key !== null) {
        openIn(key, docId);
        setState((previous) => ({
          ...previous,
          openRequest: previous.openRequest + 1,
          commentFocus: {
            docId,
            commentId,
            request: (previous.commentFocus?.request ?? 0) + 1,
          },
        }));
      }
    },
    clearCommentFocus: (request) =>
      setState((previous) =>
        previous.commentFocus?.request === request ? { ...previous, commentFocus: null } : previous,
      ),
    createDoc: (folderId = null, kind = "doc", options) =>
      createAndOpen(
        (accountId, workspaceId) =>
          window.zeke.createDoc(accountId, workspaceId, {
            ...(folderId === null ? {} : { folderId }),
            ...(kind === "doc" ? {} : { kind }),
            ...(options?.title === undefined ? {} : { title: options.title }),
            ...(options?.seed === undefined ? {} : { seed: options.seed }),
          }),
        { ...options, isBlankProse: kind === "doc" && options?.seed === undefined },
      ),
    createSpaceDoc: (spaceId, kind, folderId = null, options) =>
      createAndOpen(
        (accountId, workspaceId) =>
          options !== undefined
            ? window.zeke.createSpaceDoc(accountId, workspaceId, spaceId, kind, folderId, options)
            : folderId === null
              ? window.zeke.createSpaceDoc(accountId, workspaceId, spaceId, kind)
              : window.zeke.createSpaceDoc(accountId, workspaceId, spaceId, kind, folderId),
        {
          showsOwnError: true,
          isBlankProse: (kind ?? "doc") === "doc" && options?.seed === undefined,
        },
      ),
    createDocFromTemplate: async (templateId, target, options) => {
      const template = findDocTemplate(templateId);
      if (template === undefined) {
        return "Template not found.";
      }
      const converted = convertTemplateToSeed(template);
      if (!converted.ok) {
        if (!options?.showsOwnError && key !== null) {
          setNotice(key, converted.error);
        }
        return converted.error;
      }
      const spaceId = target?.spaceId ?? null;
      const folderId = target?.folderId ?? null;
      if (spaceId !== null) {
        return createAndOpen(
          (accountId, workspaceId) =>
            window.zeke.createSpaceDoc(accountId, workspaceId, spaceId, "doc", folderId, {
              title: template.title,
              seed: converted.seed,
            }),
          { ...options, isBlankProse: false },
        );
      }
      return createAndOpen(
        (accountId, workspaceId) =>
          window.zeke.createDoc(accountId, workspaceId, {
            title: template.title,
            ...(folderId === null ? {} : { folderId }),
            seed: converted.seed,
          }),
        { ...options, isBlankProse: false },
      );
    },
    importFiles: async (target, options) => {
      if (entry === undefined || key === null) {
        return noAnswer;
      }
      setNotice(key, null);
      let picked;
      try {
        picked = await window.zeke.pickImportFiles({ multiple: true });
      } catch (cause) {
        console.error("Picking import files failed", cause);
        if (!options?.showsOwnError) {
          setNotice(key, noAnswer);
        }
        return noAnswer;
      }
      if (picked.status === "error") {
        if (!options?.showsOwnError) {
          setNotice(key, picked.message);
        }
        return picked.message;
      }
      const { files, errors: pickErrors } = picked.value;
      if (files.length === 0 && pickErrors.length === 0) {
        return null;
      }
      const failures: Array<{ readonly name: string; readonly reason: string }> = [...pickErrors];
      const prepared: Array<{
        readonly title: string;
        readonly seed: DocSeedEncoded;
        readonly name: string;
      }> = [];
      for (const file of files) {
        const result = convertImportFile(file);
        if (!result.ok) {
          failures.push({
            name: file.name,
            reason: result.error.replace(/^Could not import "[^"]+":\s*/, ""),
          });
        } else {
          prepared.push({
            title: docTitleFromFilename(file.name),
            seed: result.seed,
            name: file.name,
          });
        }
      }
      if (prepared.length === 0) {
        const message = formatImportErrors(failures) ?? noAnswer;
        if (!options?.showsOwnError) {
          setNotice(key, message);
        }
        return message;
      }
      const spaceId = target?.spaceId ?? null;
      const folderId = target?.folderId ?? null;
      setState((previous) => ({ ...previous, creating: previous.creating + 1 }));
      let firstCreated: DocEncoded | null = null;
      try {
        for (const item of prepared) {
          const answer =
            spaceId !== null
              ? await window.zeke.createSpaceDoc(
                  entry.accountId,
                  entry.workspace.id,
                  spaceId,
                  "doc",
                  folderId,
                  {
                    title: item.title,
                    seed: item.seed,
                  },
                )
              : await window.zeke.createDoc(entry.accountId, entry.workspace.id, {
                  title: item.title,
                  ...(folderId === null ? {} : { folderId }),
                  seed: item.seed,
                });
          if (answer.status === "done") {
            if (firstCreated === null) {
              firstCreated = answer.value;
            }
          } else {
            failures.push({ name: item.name, reason: answer.message });
          }
        }
      } catch (cause) {
        console.error("Creating imported docs failed", cause);
        failures.push({ name: "import", reason: noAnswer });
      }
      const noticeMessage = formatImportErrors(failures);
      setState((previous) => {
        const creating = previous.creating - 1;
        const nextNotice =
          !options?.showsOwnError && previous.key === key ? noticeMessage : previous.notice;
        if (firstCreated === null) {
          return { ...previous, creating, notice: nextNotice };
        }
        const docId = firstCreated.id;
        return {
          ...previous,
          creating,
          notice: nextNotice,
          createdKinds: { ...previous.createdKinds, [docId]: firstCreated.kind ?? "doc" },
          open: withOpen(previous.open, key, docId),
          titleFocus: { docId, request: (previous.titleFocus?.request ?? 0) + 1 },
          freshBlankDocId: null,
        };
      });
      return noticeMessage;
    },
    freshBlankDocId: state.key === key ? state.freshBlankDocId : null,
    kindOf: (docId) =>
      held?.docs.find((doc) => doc.id === docId)?.kind ?? state.createdKinds[docId],
    creating: state.creating > 0,
    renameDoc: (docId, title, options) =>
      act(
        (accountId, workspaceId) => window.zeke.renameDoc(accountId, workspaceId, docId, title),
        options,
      ),
    lists,
    added,
    arrange,
    moveDocHome: (docId, to, after = null, { atOnce = false } = {}) =>
      moveHome(docId, to, after, { atOnce }),
    showNotice: (sentence) => {
      if (key !== null) setNotice(key, sentence);
    },
    deleteDoc: async (docId, options) => {
      const deleted = await run(
        (accountId, workspaceId) => window.zeke.deleteDoc(accountId, workspaceId, docId),
        options,
      );
      if (!deleted.ok) {
        return deleted.error;
      }
      setState((previous) =>
        previous.open[deleted.key] === docId
          ? { ...previous, open: withOpen(previous.open, deleted.key, null) }
          : previous,
      );
      return null;
    },
    createFolder: (name, options) =>
      act(
        (accountId, workspaceId) => window.zeke.createDocFolder(accountId, workspaceId, name),
        options,
      ),
    renameFolder: (folderId, name, options) =>
      act(
        (accountId, workspaceId) =>
          window.zeke.renameDocFolder(accountId, workspaceId, folderId, name),
        options,
      ),
    deleteFolder: (folderId, options) =>
      act(
        (accountId, workspaceId) => window.zeke.deleteDocFolder(accountId, workspaceId, folderId),
        options,
      ),
    saveUnsentCopy: async (docId, title) => {
      const saved = await run((accountId, workspaceId) =>
        window.zeke.saveUnsentDocCopy(accountId, workspaceId, docId, title),
      );
      if (saved.ok) {
        // Shown by the copy's own page, once it opens (`savedCopyNotices`).
        if (saved.value.notice !== null) {
          savedCopyNotices.show(saved.value.doc.id, saved.value.notice);
        }
        openIn(saved.key, saved.value.doc.id);
      }
      return saved.ok;
    },
    duplicateWhiteboard: async (board) => {
      const copied = await run(
        (accountId, workspaceId) =>
          window.zeke.duplicateWhiteboard({ accountId, workspaceId, ...board }),
        { showsOwnError: true },
      );
      if (!copied.ok) {
        return copied;
      }
      const { doc, notice } = copied.value;
      if (notice !== null) {
        savedCopyNotices.show(doc.id, notice);
      }
      setState((previous) => ({
        ...previous,
        createdKinds: { ...previous.createdKinds, [doc.id]: "whiteboard" },
      }));
      return { ok: true, docId: doc.id };
    },
    discardUnsent: async (docId) =>
      (await act((accountId, workspaceId) =>
        window.zeke.discardUnsentDocUpdates(accountId, workspaceId, docId),
      )) === null,
    reload: () => {
      if (entry !== undefined) {
        window.zeke
          .refreshDocs(entry.accountId, entry.workspace.id)
          .catch((error: unknown) => console.error("Could not load the docs again", error));
      }
    },
  };
}
