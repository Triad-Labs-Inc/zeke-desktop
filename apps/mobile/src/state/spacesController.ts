import {
  type DocKind,
  normalizeDocFolderName,
  normalizeSpaceDescription,
  normalizeSpaceName,
} from "@zeke/shared/docRules";
import type { ApiClient, ApiFailure, ApiResult } from "../lib/apiClient.ts";
import type { CacheDb } from "../lib/cacheDb.ts";
import { docTitleOf } from "../lib/docsListModel.ts";
import {
  docFailureSentence,
  failureSentence,
  listChanged,
  spaceFailureSentence,
} from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import {
  type AccessQuestion,
  type HereNow,
  hereNowChanged,
  hereNowSaid,
  moveToSpaceQuestion,
  spacesInOrder,
} from "../lib/spacesModel.ts";
import {
  newestItems,
  nextNumber,
  noAnswers,
  type Numbered,
  numberOf,
  type SpaceAnswers,
  withItem,
  withList,
} from "../lib/newestAnswers.ts";
import {
  type Doc,
  type DocDetails,
  docOfDetails,
  type DocRole,
  type SpaceDetails,
  type SpaceFolder,
  type SpaceSummary,
} from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import type { DocsListController } from "./docsListController.ts";
import {
  type ActionResult,
  sameBinding,
  switchedProblem,
  type WorkspaceBinding,
  type WorkspaceController,
} from "./workspaceController.ts";

/**
 * The Spaces of the workspace the person is in, for the Spaces tab and a
 * Space's home, bound with the workspace for as long as the session
 * lives, as the docs list is (`docsListController.ts`).
 *
 * The list opens from the phone's copy at once (`loadSpaceList`), then
 * asks the server; every answer replaces the copy and is saved again. A
 * `SpacesChanged` notice from the workspace's room, a reconnect, and pull
 * to refresh read it again, with the homes opened since (a Space's
 * members and its own list of documents). A `DocsChanged` reads those
 * homes' documents again.
 *
 * A Space's own list of documents goes to the docs list
 * (`keepSpaceDocs`), as does a doc a write made or moved, so every screen
 * reads the documents there. Of what the list, a home and a write say of a
 * Space (its name, its folders, the person's role, how many are in it, or
 * that it is gone) the answer that started last shows, in the list and the
 * home alike (`newestAnswers.ts`); a write's answer overtaken by a newer
 * one is read again instead.
 *
 * Every bind grows `generation`, and every answer is checked against the
 * one it started in, so nothing of one workspace or account shows in
 * another.
 */

/** What a Space's home knows of it beyond its summary: its members. */
export interface SpaceHome {
  /** The Space as the list has it, with its members; `null` until those were read. */
  readonly details: SpaceDetails | null;
  /**
   * Whether the server answered its details and documents on this visit, and
   * the latest read did not fail: what a previous visit left shows, but is
   * not taken as all there is.
   */
  readonly read: boolean;
  /** The person is not in it (any more), or it is gone. */
  readonly missing: boolean;
  readonly problem: string | null;
}

/** A home as this holds it; the rest of a {@link SpaceHome} is of the Space itself. */
interface HeldHome {
  /** When it was last opened: a Space gone before may be back. */
  readonly openedAt: number;
  readonly members: Numbered<SpaceDetails["members"]> | null;
  readonly read: boolean;
  readonly problem: string | null;
}

export interface SpacesSnapshot {
  readonly status: "idle" | "loading" | "ready";
  /** Shown from the phone's copy: the server has not answered yet. */
  readonly fromCache: boolean;
  /** The Spaces the person is in, in their own order (`spacesInOrder`). */
  readonly spaces: ReadonlyArray<SpaceSummary>;
  /** Why the list may be out of date, or `null`. */
  readonly problem: string | null;
  /** The homes opened since the bind, by Space id. */
  readonly homes: Readonly<Record<string, SpaceHome>>;
  /** How many people have each Space document open, while the room is connected. */
  readonly hereNow: HereNow;
}

export interface SpacesServices {
  readonly api: Pick<
    ApiClient,
    | "listSpaces"
    | "createSpace"
    | "getSpace"
    | "updateSpace"
    | "deleteSpace"
    | "listSpaceDocs"
    | "createSpaceDoc"
    | "setSpaceMember"
    | "removeSpaceMember"
    | "leaveSpace"
    | "moveDocToSpace"
    | "getDocDetails"
    | "setDocSpaceFolder"
    | "createSpaceFolder"
    | "renameSpaceFolder"
    | "deleteSpaceFolder"
  >;
  readonly cache: () => Pick<CacheDb, "loadSpaceList" | "saveSpaceList"> | null;
  readonly workspace: Pick<WorkspaceController, "attach">;
  readonly docsList: Pick<DocsListController, "keepDoc" | "keepSpaceDocs" | "refresh">;
  readonly now: () => number;
  readonly onSessionEnded: (accountId: string) => void;
}

const nobodyHere: HereNow = {};

const initialSnapshot: SpacesSnapshot = {
  status: "idle",
  fromCache: false,
  spaces: [],
  problem: null,
  homes: {},
  hereNow: nobodyHere,
};

const notInWorkspace = "You're no longer in this workspace.";
const nameProblem = "A Space name needs 1 to 100 characters.";
const descriptionProblem = "A description can be at most 500 characters.";

const folderNameProblem = "A folder name needs 1 to 100 characters.";

/** A Space's summary from its details, for the list. */
const summaryOf = (details: SpaceDetails): SpaceSummary => ({
  _tag: "SpaceSummary",
  id: details.id,
  name: details.name,
  description: details.description,
  createdBy: details.createdBy,
  role: details.role,
  canDelete: details.canDelete,
  memberCount: details.memberCount,
  ...(details.position === undefined ? {} : { position: details.position }),
  ...(details.folders === undefined ? {} : { folders: details.folders }),
  createdAt: details.createdAt,
  updatedAt: details.updatedAt,
});

const isSpaceGone = (failure: ApiFailure) =>
  failure.kind === "refused" && failure.tag === "SpaceNotFound";

export const createSpacesController = (services: SpacesServices) => {
  const { api } = services;
  let snapshot: SpacesSnapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** What the server said of each Space, by the list, its home or a write. */
  let answers: SpaceAnswers = noAnswers;
  /** The homes opened since the bind. */
  let held: ReadonlyMap<string, HeldHome> = new Map();
  /** The latest read of each home sent: only its answer says how the home stands. */
  const homeReads = new Map<string, number>();
  /** The name of the doc whose move waits to hear who can open it, or `null`. */
  let checking: string | null = null;
  let serverAnswered = false;
  let connected = false;
  /** Grows when the account or workspace changes (not for a new token). */
  let placeVersion = 0;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<SpacesSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  /** Shows the newest of what the server said of every Space, in the list and the homes. */
  const show = (change: Partial<SpacesSnapshot> = {}) => {
    const spaces = spacesInOrder(newestItems(answers));
    const byId = new Map(spaces.map((space) => [space.id, space]));
    const homes = Object.fromEntries(
      [...held].map(([id, home]): readonly [string, SpaceHome] => {
        const space = byId.get(id);
        const missing = space === undefined && numberOf(answers, id) > home.openedAt;
        return [
          id,
          {
            details:
              space === undefined || home.members === null
                ? null
                : { ...space, _tag: "SpaceDetails", members: home.members.value },
            read: home.read && !missing,
            missing,
            problem: missing ? null : home.problem,
          },
        ];
      }),
    );
    update({ ...change, spaces, homes });
  };

  const hold = (spaceId: string, change: Partial<HeldHome>) => {
    const home = held.get(spaceId) ?? { openedAt: -1, members: null, read: false, problem: null };
    held = new Map(held).set(spaceId, { ...home, ...change });
  };

  /** Takes a Space with its members, as the answer with the number `at` has it. */
  const keepDetails = (details: SpaceDetails, at: number) => {
    answers = withItem(answers, details.id, { at, value: summaryOf(details) });
    if (at > (held.get(details.id)?.members?.at ?? -1)) {
      hold(details.id, { members: { at, value: details.members } });
    }
  };

  /** Takes that a Space is gone for the person, and its documents with it. */
  const keepGone = (spaceId: string, at: number) => {
    answers = withItem(answers, spaceId, { at, value: null });
    services.docsList.keepSpaceDocs(spaceId, [], at);
  };

  const isShown = (spaceId: string) => snapshot.spaces.some(({ id }) => id === spaceId);

  /** Whether an answer newer than `at` says that the person is not in the Space. */
  const isGoneSince = (spaceId: string, at: number) =>
    numberOf(answers, spaceId) > at && !newestItems(answers).some(({ id }) => id === spaceId);

  const current = (started: number) => (started === generation ? binding : null);

  const failed = (bound: WorkspaceBinding, failure: ApiFailure) => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    }
  };

  const saveCopy = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null || current(started) === null) {
      return;
    }
    await cache
      .saveSpaceList(bound.accountId, bound.workspaceId, snapshot.spaces, services.now())
      .catch(() => undefined);
  };

  const hydrate = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    if (cache === null) {
      return;
    }
    const saved = await cache
      .loadSpaceList(bound.accountId, bound.workspaceId)
      .catch(() => undefined);
    if (saved === undefined || current(started) === null || serverAnswered) {
      return;
    }
    answers = withList(answers, { at: 0, value: saved });
    show({ status: "ready", fromCache: true });
  };

  /** Reads one Space's details and its own list of documents. */
  const loadHome = async (spaceId: string): Promise<void> => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const at = nextNumber();
    homeReads.set(spaceId, at);
    const [details, docs] = await Promise.all([
      api.getSpace(bound.token, bound.workspaceId, spaceId),
      api.listSpaceDocs(bound.token, bound.workspaceId, spaceId),
    ]);
    if (current(started) === null || homeReads.get(spaceId) !== at) {
      return;
    }
    if ((!details.ok && isSpaceGone(details.error)) || (!docs.ok && isSpaceGone(docs.error))) {
      if (numberOf(answers, spaceId) > at && isShown(spaceId)) {
        // The person is in it again since.
        return loadHome(spaceId);
      }
      keepGone(spaceId, at);
      show();
      return;
    }
    const failure = !details.ok ? details.error : !docs.ok ? docs.error : null;
    if (failure !== null) {
      failed(bound, failure);
    }
    if (details.ok) {
      keepDetails(details.value, at);
    }
    hold(spaceId, {
      read: failure === null,
      problem: failure === null ? null : failureSentence(failure),
    });
    // Before the home says it was read: its documents are then all there.
    if (docs.ok && !isGoneSince(spaceId, at)) {
      services.docsList.keepSpaceDocs(spaceId, docs.value.docs, at);
    }
    show();
  };

  const load = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const at = nextNumber();
    const result = await api.listSpaces(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      failed(bound, result.error);
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    serverAnswered = true;
    const before = snapshot.spaces;
    answers = withList(answers, { at, value: result.value.spaces });
    show({ status: "ready", fromCache: false, problem: null });
    for (const { id } of before) {
      if (!isShown(id)) {
        services.docsList.keepSpaceDocs(id, [], at);
      }
    }
    await saveCopy(started, bound);
  };

  let refresh = coalesced(load);

  /** Reads again every home opened since the bind that is still listed. */
  const refreshHomes = () => {
    for (const [spaceId, { missing }] of Object.entries(snapshot.homes)) {
      if (!missing) {
        void loadHome(spaceId);
      }
    }
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    generation += 1;
    binding = next;
    refresh = coalesced(load);
    if (!sameWorkspace) {
      placeVersion += 1;
      serverAnswered = false;
      answers = noAnswers;
      held = new Map();
      homeReads.clear();
      checking = null;
      update(next === null ? initialSnapshot : { ...initialSnapshot, status: "loading" });
    }
    if (next === null) {
      return;
    }
    void hydrate(generation, next);
    void refresh();
    // The reads the old token started are dropped: the open homes need theirs.
    refreshHomes();
  };

  const heard = (notice: LiveNotice) => {
    if (binding === null) {
      return;
    }
    if (notice["_tag"] === "Hello") {
      update({ hereNow: hereNowSaid(notice.hereNow ?? []) });
    } else if (notice["_tag"] === "SpaceDocHereNow") {
      update({ hereNow: hereNowChanged(snapshot.hereNow, notice) });
    } else if (notice["_tag"] === "SpacesChanged") {
      void refresh();
      refreshHomes();
    } else if (notice["_tag"] === "DocsChanged") {
      refreshHomes();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !connected;
    connected = status === "connected";
    if (!connected && snapshot.hereNow !== nobodyHere) {
      // Nobody tells the counts any more; the next Hello says them anew.
      update({ hereNow: nobodyHere });
    }
    if (reconnected && binding !== null && snapshot.status === "ready") {
      void refresh();
      refreshHomes();
    }
  };

  /** Reads the list, and the Space's home if it is held, again. */
  const readAgain = async (spaceId: string): Promise<void> => {
    await Promise.all([
      refresh(),
      snapshot.homes[spaceId]?.missing === false ? loadHome(spaceId) : null,
    ]);
  };

  /**
   * Runs one write against the bound workspace; a confirmed one shows at
   * once (`apply`, with the number of its answer). One in the Space `spaceId`
   * that a newer answer has decided on while it was out does not, and waits
   * for the Space to be read again, unless it is shown `always`: a new doc,
   * which opens at once, and what takes something away for good. A refused
   * one says that what the phone has of the Space is old, which is then read
   * again too.
   */
  const write = async <A>(
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A, at: number) => void,
    {
      spaceId = null,
      always = false,
    }: { readonly spaceId?: string | null; readonly always?: boolean } = {},
  ): Promise<ActionResult<A>> => {
    const startedPlace = placeVersion;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const sentAt = nextNumber();
    const result = await send(bound);
    const now = binding;
    if (placeVersion !== startedPlace || now === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      failed(bound, result.error);
      if (spaceId !== null && result.error.kind === "refused") {
        void readAgain(spaceId);
        void services.docsList.refresh();
      } else {
        void refresh();
      }
      return { ok: false, problem: spaceFailureSentence(result.error) };
    }
    if (spaceId !== null && !always && numberOf(answers, spaceId) > sentAt) {
      await readAgain(spaceId);
      return { ok: true, value: result.value };
    }
    apply(result.value, nextNumber());
    show();
    void saveCopy(generation, now);
    void refresh();
    return { ok: true, value: result.value };
  };

  /** A Space as the server has it now, which the list and its home then show; a failure says why. */
  const readSpace = async (spaceId: string): Promise<ActionResult<SpaceDetails>> => {
    const startedPlace = placeVersion;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const at = nextNumber();
    const result = await api.getSpace(bound.token, bound.workspaceId, spaceId);
    if (placeVersion !== startedPlace) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      failed(bound, result.error);
      if (isSpaceGone(result.error)) {
        keepGone(spaceId, at);
        show();
      }
      return { ok: false, problem: spaceFailureSentence(result.error) };
    }
    if (numberOf(answers, spaceId) > at) {
      // Something newer is known of it: read once more, after that.
      return readSpace(spaceId);
    }
    keepDetails(result.value, at);
    show();
    return { ok: true, value: result.value };
  };

  /** A doc with its own sharing, as the server has it now. */
  const readDoc = async (docId: string): Promise<ActionResult<DocDetails>> => {
    const startedPlace = placeVersion;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const result = await api.getDocDetails(bound.token, bound.workspaceId, docId);
    if (placeVersion !== startedPlace) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      failed(bound, result.error);
      return { ok: false, problem: docFailureSentence(result.error) };
    }
    return { ok: true, value: result.value };
  };

  /** Changes a Space's folders, as of the answer with the number `at`. */
  const changeFolders = (
    spaceId: string,
    at: number,
    change: (folders: ReadonlyArray<SpaceFolder>) => ReadonlyArray<SpaceFolder>,
  ) => {
    const space = snapshot.spaces.find(({ id }) => id === spaceId);
    if (space !== undefined) {
      const value = { ...space, folders: change(space.folders ?? []) };
      answers = withItem(answers, spaceId, { at, value });
    }
  };

  /** `folder` as the server answered it, new or renamed. */
  const keepFolder = (spaceId: string, folder: SpaceFolder, at: number) =>
    changeFolders(spaceId, at, (folders) => [
      ...folders.filter(({ id }) => id !== folder.id),
      folder,
    ]);

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Binds the Spaces with the workspace from now on, and hears its room. */
    start: () => {
      detach ??= services.workspace.attach({ bind, heard, liveStatus });
    },

    stop: () => {
      detach?.();
      detach = null;
      generation += 1;
      binding = null;
    },

    /** Reads the list again: pull to refresh. */
    refresh: () => refresh(),

    /** A Space's home opened: nothing an earlier visit read counts as known until this read answers. */
    openHome: (spaceId: string) => {
      hold(spaceId, { read: false, openedAt: nextNumber() });
      show();
      return loadHome(spaceId);
    },

    /** Reads the home on screen again: pulled to refresh, or after a write elsewhere. */
    refreshHome: (spaceId: string) => loadHome(spaceId),

    /**
     * A new Space the person makes and edits, with its first members, if
     * any, in the same write: one who cannot be added refuses it all.
     */
    createSpace: (
      name: string,
      members: { readonly userIds: ReadonlyArray<string>; readonly role: DocRole } | null = null,
    ): Promise<ActionResult<SpaceDetails>> => {
      const normalized = normalizeSpaceName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: nameProblem });
      }
      return write(
        (bound) =>
          api.createSpace(bound.token, bound.workspaceId, {
            name: normalized,
            ...(members === null || members.userIds.length === 0 ? {} : { members }),
          }),
        keepDetails,
      );
    },

    /** Renames a Space (editors). */
    renameSpace: (spaceId: string, name: string): Promise<ActionResult<SpaceDetails>> => {
      const normalized = normalizeSpaceName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: nameProblem });
      }
      return write(
        (bound) => api.updateSpace(bound.token, bound.workspaceId, spaceId, { name: normalized }),
        keepDetails,
        { spaceId },
      );
    },

    /** Describes a Space, or clears its description with a blank one (editors). */
    describeSpace: (spaceId: string, description: string): Promise<ActionResult<SpaceDetails>> => {
      const described = normalizeSpaceDescription(description);
      if (described === undefined) {
        return Promise.resolve({ ok: false, problem: descriptionProblem });
      }
      return write(
        (bound) =>
          api.updateSpace(bound.token, bound.workspaceId, spaceId, { description: described }),
        keepDetails,
        { spaceId },
      );
    },

    /** Deletes a Space; its documents go back to their owners' Personal. */
    deleteSpace: async (spaceId: string): Promise<ActionResult> => {
      const result = await write(
        (bound) => api.deleteSpace(bound.token, bound.workspaceId, spaceId),
        (_gone, at) => keepGone(spaceId, at),
      );
      if (result.ok) {
        void services.docsList.refresh();
      }
      return result.ok ? { ok: true, value: undefined } : result;
    },

    /** Leaves a Space; refused for its last editor. */
    leaveSpace: async (spaceId: string): Promise<ActionResult> => {
      const result = await write(
        (bound) => api.leaveSpace(bound.token, bound.workspaceId, spaceId),
        (_gone, at) => keepGone(spaceId, at),
      );
      if (result.ok) {
        void services.docsList.refresh();
      }
      return result.ok ? { ok: true, value: undefined } : result;
    },

    /** Gives a member another role, or adds someone (editors). */
    setMemberRole: (
      spaceId: string,
      userId: string,
      role: DocRole,
    ): Promise<ActionResult<SpaceDetails>> =>
      write(
        (bound) => api.setSpaceMember(bound.token, bound.workspaceId, spaceId, { userId, role }),
        keepDetails,
        { spaceId },
      ),

    /** Removes another member (editors). */
    removeMember: (spaceId: string, userId: string): Promise<ActionResult<SpaceDetails>> =>
      write(
        (bound) => api.removeSpaceMember(bound.token, bound.workspaceId, spaceId, userId),
        keepDetails,
        { spaceId },
      ),

    /** A new document of any kind in a Space (editors), in its folder when given; the answer opens it. */
    createSpaceDoc: (
      spaceId: string,
      kind: DocKind,
      folderId: string | null = null,
    ): Promise<ActionResult<Doc>> =>
      write(
        (bound) =>
          api.createSpaceDoc(bound.token, bound.workspaceId, spaceId, {
            ...(kind === "doc" ? {} : { kind }),
            ...(folderId === null ? {} : { folderId }),
          }),
        (doc) => void services.docsList.keepDoc(doc),
        { spaceId, always: true },
      ),

    /**
     * Puts a Space's document in one of its folders, or out of any (`null`);
     * editors, whoever owns it. Refused once the document is in another Space.
     */
    moveDocToFolder: async (
      spaceId: string,
      docId: string,
      folderId: string | null,
    ): Promise<ActionResult<Doc>> => {
      const sentAt = nextNumber();
      const result = await write(
        (bound) => api.setDocSpaceFolder(bound.token, bound.workspaceId, docId, folderId, spaceId),
        () => undefined,
        { spaceId, always: true },
      );
      if (result.ok) {
        await services.docsList.keepDoc(result.value, sentAt);
      }
      return result;
    },

    /** A new folder in a Space (editors), for everyone in it. */
    createFolder: (spaceId: string, name: string): Promise<ActionResult<SpaceFolder>> => {
      const normalized = normalizeDocFolderName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: folderNameProblem });
      }
      return write(
        (bound) => api.createSpaceFolder(bound.token, bound.workspaceId, spaceId, normalized),
        (folder, at) => keepFolder(spaceId, folder, at),
        { spaceId },
      );
    },

    renameFolder: (
      spaceId: string,
      folderId: string,
      name: string,
    ): Promise<ActionResult<SpaceFolder>> => {
      const normalized = normalizeDocFolderName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: folderNameProblem });
      }
      return write(
        (bound) =>
          api.renameSpaceFolder(bound.token, bound.workspaceId, spaceId, folderId, normalized),
        (folder, at) => keepFolder(spaceId, folder, at),
        { spaceId },
      );
    },

    /** Deletes a Space's folder (editors); its documents stay, in no folder. */
    deleteFolder: async (spaceId: string, folderId: string): Promise<ActionResult> => {
      const result = await write(
        (bound) => api.deleteSpaceFolder(bound.token, bound.workspaceId, spaceId, folderId),
        (_deleted, at) =>
          changeFolders(spaceId, at, (folders) => folders.filter(({ id }) => id !== folderId)),
        { spaceId, always: true },
      );
      if (result.ok) {
        // Until they are read again, its documents name a folder that is gone: they show in none.
        void services.docsList.refresh();
        void loadHome(spaceId);
      }
      return result.ok ? { ok: true, value: undefined } : result;
    },

    /**
     * What moving `doc` into a Space asks first (`moveToSpaceQuestion`), from
     * its own sharing and both Spaces, read now: the lists miss what a notice
     * not heard would have said. What cannot be read is a problem, and
     * nothing moves. One move is asked about at a time, so no question covers
     * another or is taken for it.
     */
    questionOfMove: async (
      doc: Pick<Doc, "id" | "spaceId" | "title">,
      spaceId: string,
    ): Promise<ActionResult<AccessQuestion | null>> => {
      if (checking !== null) {
        return {
          ok: false,
          problem: `Checking who can open ${checking}. Try again in a moment.`,
        };
      }
      const startedPlace = placeVersion;
      checking = docTitleOf(doc.title);
      try {
        const [details, target, source] = await Promise.all([
          readDoc(doc.id),
          readSpace(spaceId),
          doc.spaceId === null ? null : readSpace(doc.spaceId),
        ]);
        if (!details.ok) {
          return details;
        }
        if (!target.ok) {
          return target;
        }
        if (source !== null && !source.ok) {
          return source;
        }
        if (details.value.spaceId !== doc.spaceId) {
          void services.docsList.refresh();
          refreshHomes();
          return { ok: false, problem: listChanged };
        }
        return {
          ok: true,
          value: moveToSpaceQuestion(details.value, target.value, source?.value ?? null),
        };
      } finally {
        if (placeVersion === startedPlace) {
          checking = null;
        }
      }
    },

    /** Moves a doc of the person's own into a Space where they can edit. */
    moveDocToSpace: async (docId: string, spaceId: string): Promise<ActionResult<DocDetails>> => {
      const sentAt = nextNumber();
      const result = await write(
        (bound) => api.moveDocToSpace(bound.token, bound.workspaceId, docId, spaceId),
        () => undefined,
      );
      if (result.ok) {
        await services.docsList.keepDoc(docOfDetails(result.value), sentAt);
        void loadHome(spaceId);
      }
      return result;
    },
  };
};

export type SpacesController = ReturnType<typeof createSpacesController>;
