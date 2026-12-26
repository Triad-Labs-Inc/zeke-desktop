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
import type {
  Doc,
  DocDetails,
  DocRole,
  SpaceDetails,
  SpaceFolder,
  SpaceSummary,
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
 * A Space's documents are also in the workspace's docs list
 * (`Doc.spaceId`); its own list (`listSpaceDocs`) only fills in what the
 * docs list has not caught up with yet. Writes that make or move a doc
 * hand it to the docs list at once (`keepDoc`).
 *
 * Every bind grows `generation`, and every answer is checked against the
 * one it started in, so nothing of one workspace or account shows in
 * another. Nor does an answer overtaken by a newer one put back what that
 * took away: `clock` numbers what is sent and what answers, and whatever is
 * overtaken is read again, as in the docs list.
 */

/** What a Space's home knows of it beyond its summary: its members and its own doc list. */
export interface SpaceHome {
  readonly details: SpaceDetails | null;
  readonly docs: ReadonlyArray<Doc> | null;
  /**
   * Whether the server answered both on this visit, and the latest read did
   * not fail: what a previous visit left shows, but nothing is taken from it.
   */
  readonly read: boolean;
  /** The person is not in it (any more), or it is gone. */
  readonly missing: boolean;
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
  readonly docsList: Pick<DocsListController, "keepDoc" | "mark" | "refresh">;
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

const emptyHome: SpaceHome = {
  details: null,
  docs: null,
  read: false,
  missing: false,
  problem: null,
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
  /** Numbers what is sent and what answers, in order. */
  let clock = 0;
  /** When the last confirmed write answered: a list or home read sent before is read again. */
  let wroteAt = 0;
  /** When the list shown was asked for. */
  let listedAt = 0;
  /** When each Space's own answer shown (or that it is gone) was asked for. */
  const spaceReadAt = new Map<string, number>();
  /** The latest read of each home sent, so an older answer never overwrites a newer one. */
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

  const setHome = (spaceId: string, change: Partial<SpaceHome>) => {
    const home = snapshot.homes[spaceId] ?? emptyHome;
    update({ homes: { ...snapshot.homes, [spaceId]: { ...home, ...change } } });
  };

  const withoutSpace = (spaceId: string) => {
    const { [spaceId]: _gone, ...homes } = snapshot.homes;
    return { spaces: snapshot.spaces.filter(({ id }) => id !== spaceId), homes };
  };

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
    const sentAt = ++clock;
    const saved = await cache
      .loadSpaceList(bound.accountId, bound.workspaceId)
      .catch(() => undefined);
    if (saved === undefined || current(started) === null || serverAnswered) {
      return;
    }
    if (wroteAt > sentAt) {
      return;
    }
    // A Space read by itself since is as that says, gone ones included.
    update({ status: "ready", fromCache: true, spaces: spacesInOrder(withNewer(saved, 0)) });
  };

  const isSpaceReadSince = (spaceId: string, sentAt: number) =>
    (spaceReadAt.get(spaceId) ?? 0) > sentAt;

  /** A list asked for at `sentAt`, with every Space read by itself since as that read says. */
  const withNewer = (spaces: ReadonlyArray<SpaceSummary>, sentAt: number) => {
    const isOlder = ({ id }: SpaceSummary) => !isSpaceReadSince(id, sentAt);
    const ids = new Set(spaces.map(({ id }) => id));
    return [
      ...spaces.flatMap((space) => {
        if (isOlder(space)) {
          return [space];
        }
        const home = snapshot.homes[space.id];
        return home?.missing === true
          ? []
          : [
              home?.details === undefined || home.details === null
                ? space
                : summaryOf(home.details),
            ];
      }),
      ...snapshot.spaces.filter((space) => !ids.has(space.id) && !isOlder(space)),
    ];
  };

  /** Reads one Space's details and its own list of documents into its home. */
  const loadHome = async (spaceId: string): Promise<void> => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const sentAt = ++clock;
    homeReads.set(spaceId, sentAt);
    const [details, docs] = await Promise.all([
      api.getSpace(bound.token, bound.workspaceId, spaceId),
      api.listSpaceDocs(bound.token, bound.workspaceId, spaceId),
    ]);
    if (current(started) === null || homeReads.get(spaceId) !== sentAt) {
      return;
    }
    if (wroteAt > sentAt) {
      return loadHome(spaceId);
    }
    const isListed = snapshot.spaces.some(({ id }) => id === spaceId);
    const listIsNewer = listedAt > sentAt;
    if ((!details.ok && isSpaceGone(details.error)) || (!docs.ok && isSpaceGone(docs.error))) {
      if (listIsNewer && isListed) {
        return loadHome(spaceId);
      }
      spaceReadAt.set(spaceId, sentAt);
      update(withoutSpace(spaceId));
      setHome(spaceId, { ...emptyHome, missing: true });
      return;
    }
    if (listIsNewer && !isListed) {
      // Out of the person's list since this was asked for: it stays gone.
      setHome(spaceId, { ...emptyHome, missing: true });
      return;
    }
    const failure = !details.ok ? details.error : !docs.ok ? docs.error : null;
    if (failure !== null) {
      failed(bound, failure);
    }
    setHome(spaceId, {
      missing: false,
      read: failure === null,
      problem: failure === null ? null : failureSentence(failure),
      ...(details.ok ? { details: details.value } : {}),
      ...(docs.ok ? { docs: docs.value.docs } : {}),
    });
    if (details.ok) {
      spaceReadAt.set(spaceId, sentAt);
    }
    if (details.ok && isListed && !listIsNewer) {
      // The list shows its name and member count as the home read them.
      const summary = summaryOf(details.value);
      update({
        spaces: spacesInOrder(
          snapshot.spaces.map((space) => (space.id === spaceId ? summary : space)),
        ),
      });
    }
  };

  const load = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    const sentAt = ++clock;
    const result = await api.listSpaces(bound.token, bound.workspaceId);
    if (current(started) === null) {
      return;
    }
    if (!result.ok) {
      failed(bound, result.error);
      update({ status: "ready", problem: failureSentence(result.error) });
      return;
    }
    if (wroteAt > sentAt) {
      void refresh();
      return;
    }
    serverAnswered = true;
    const spaces = withNewer(result.value.spaces, sentAt);
    listedAt = sentAt;
    const listed = new Set(spaces.map(({ id }) => id));
    // A home of a Space no longer listed is gone for the person, unless it was read since.
    const homes = Object.fromEntries(
      Object.entries(snapshot.homes).map(([id, home]) =>
        listed.has(id) || isSpaceReadSince(id, sentAt)
          ? [id, home]
          : [id, { ...emptyHome, missing: true }],
      ),
    );
    update({
      status: "ready",
      fromCache: false,
      spaces: spacesInOrder(spaces),
      problem: null,
      homes,
    });
    await saveCopy(started, bound);
  };

  let refresh = coalesced(load);

  /** Reads again every home opened since the bind that is still listed. */
  const refreshHomes = () => {
    for (const [spaceId, home] of Object.entries(snapshot.homes)) {
      if (!home.missing) {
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
      homeReads.clear();
      spaceReadAt.clear();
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

  /** Whether what shows of the Space may be newer than the answer to something sent at `sentAt`. */
  const isOvertaken = (spaceId: string, sentAt: number) =>
    listedAt > sentAt || wroteAt > sentAt || isSpaceReadSince(spaceId, sentAt);

  /** Reads the list, and the Space's home if it is held, again. */
  const readAgain = async (spaceId: string): Promise<void> => {
    await Promise.all([
      refresh(),
      snapshot.homes[spaceId]?.missing === false ? loadHome(spaceId) : null,
    ]);
  };

  /**
   * Runs one write against the bound workspace; a confirmed one shows at
   * once (`apply`). One in the Space `spaceId` that was overtaken while it
   * was out does not, and waits for the Space to be read again, unless it is
   * shown `always`: a new doc, which opens at once, and what takes something
   * away for good. A refused one says that what the phone has of the Space
   * is old, which is then read again too.
   */
  const write = async <A>(
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A) => void,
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
    const sentAt = ++clock;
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
    const overtakenIn =
      spaceId !== null && !always && isOvertaken(spaceId, sentAt) ? spaceId : null;
    wroteAt = ++clock;
    if (overtakenIn !== null) {
      await readAgain(overtakenIn);
      return { ok: true, value: result.value };
    }
    apply(result.value);
    void saveCopy(generation, now);
    void refresh();
    return { ok: true, value: result.value };
  };

  /** A write that answers the Space with its members: the list and its home show it. */
  const keepDetails = (details: SpaceDetails) => {
    const summary = summaryOf(details);
    update({
      spaces: spacesInOrder([...snapshot.spaces.filter(({ id }) => id !== details.id), summary]),
    });
    setHome(details.id, { details, missing: false });
  };

  /** A Space as the server has it now, which the list and its home then show; a failure says why. */
  const readSpace = async (spaceId: string): Promise<ActionResult<SpaceDetails>> => {
    const startedPlace = placeVersion;
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: notInWorkspace };
    }
    const sentAt = ++clock;
    const result = await api.getSpace(bound.token, bound.workspaceId, spaceId);
    if (placeVersion !== startedPlace) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      failed(bound, result.error);
      return { ok: false, problem: spaceFailureSentence(result.error) };
    }
    if (wroteAt > sentAt) {
      // A write landed while it was read: read once more, after it.
      return readSpace(spaceId);
    }
    if (!isOvertaken(spaceId, sentAt)) {
      spaceReadAt.set(spaceId, sentAt);
      keepDetails(result.value);
    }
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

  /** A doc the server answered shows in its Space's home at once, if that is held. */
  const keepInHome = (spaceId: string, doc: Doc) => {
    const docs = snapshot.homes[spaceId]?.docs ?? null;
    if (docs !== null) {
      setHome(spaceId, { docs: [doc, ...docs.filter(({ id }) => id !== doc.id)] });
    }
  };

  /** A doc that is gone, or in another Space now, leaves the homes that have it. */
  const dropFromHomes = (docId: string) => {
    for (const [spaceId, { docs }] of Object.entries(snapshot.homes)) {
      if (docs?.some(({ id }) => id === docId) === true) {
        setHome(spaceId, { docs: docs.filter(({ id }) => id !== docId) });
      }
    }
  };

  /** Changes a Space's folders where the list and its home hold them. */
  const changeFolders = (
    spaceId: string,
    change: (folders: ReadonlyArray<SpaceFolder>) => ReadonlyArray<SpaceFolder>,
  ) => {
    update({
      spaces: snapshot.spaces.map((space) =>
        space.id === spaceId ? { ...space, folders: change(space.folders ?? []) } : space,
      ),
    });
    const details = snapshot.homes[spaceId]?.details ?? null;
    if (details !== null) {
      setHome(spaceId, { details: { ...details, folders: change(details.folders ?? []) } });
    }
  };

  /** `folder` as the server answered it, new or renamed. */
  const keepFolder = (spaceId: string, folder: SpaceFolder) =>
    changeFolders(spaceId, (folders) => [...folders.filter(({ id }) => id !== folder.id), folder]);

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
      setHome(spaceId, { read: false });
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
        (details) => {
          keepDetails(details);
          setHome(details.id, { docs: [] });
        },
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
        () => update(withoutSpace(spaceId)),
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
        () => update(withoutSpace(spaceId)),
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
        (doc) => {
          void services.docsList.keepDoc(doc);
          keepInHome(spaceId, doc);
        },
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
      const sentAt = services.docsList.mark();
      const result = await write(
        (bound) => api.setDocSpaceFolder(bound.token, bound.workspaceId, docId, folderId, spaceId),
        (doc) => keepInHome(spaceId, doc),
        { spaceId },
      );
      if (result.ok) {
        await services.docsList.keepDoc(result.value, sentAt);
      }
      return result;
    },

    /** A doc deleted from the docs list: no home shows it, and none on its way brings it back. */
    forgetDoc: (docId: string) => {
      wroteAt = ++clock;
      dropFromHomes(docId);
    },

    /** A new folder in a Space (editors), for everyone in it. */
    createFolder: (spaceId: string, name: string): Promise<ActionResult<SpaceFolder>> => {
      const normalized = normalizeDocFolderName(name);
      if (normalized === null) {
        return Promise.resolve({ ok: false, problem: folderNameProblem });
      }
      return write(
        (bound) => api.createSpaceFolder(bound.token, bound.workspaceId, spaceId, normalized),
        (folder) => keepFolder(spaceId, folder),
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
        (folder) => keepFolder(spaceId, folder),
        { spaceId },
      );
    },

    /** Deletes a Space's folder (editors); its documents stay, in no folder. */
    deleteFolder: async (spaceId: string, folderId: string): Promise<ActionResult> => {
      const result = await write(
        (bound) => api.deleteSpaceFolder(bound.token, bound.workspaceId, spaceId, folderId),
        () => changeFolders(spaceId, (folders) => folders.filter(({ id }) => id !== folderId)),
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
      const result = await write(
        (bound) => api.moveDocToSpace(bound.token, bound.workspaceId, docId, spaceId),
        () => dropFromHomes(docId),
      );
      if (result.ok) {
        void services.docsList.refresh();
        void loadHome(spaceId);
      }
      return result;
    },
  };
};

export type SpacesController = ReturnType<typeof createSpacesController>;
