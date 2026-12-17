import type { SpacesViewEncoded } from "@zeke/shared";
import type { SpaceDetailsEncoded, SpacesZekeApi } from "../src/spacesIpc.ts";

/**
 * Spaces' part of the fake `window.zeke` (`stubZeke`): a small in-memory
 * main process over `spaces` (none by default). `openSpaceHome` shows the
 * Space's home from `spaceHomes` (or leaves it loading when it has none),
 * and `createSpace` adds a Space (or answers `createSpaceAnswer`); the
 * Space actions change the held details and the list as main would (or
 * answer `spaceActionAnswer`); each
 * records itself in `spaceCalls` and pushes the new view as main would. A
 * Space's documents are the fake docs list's (`fakeDocs.ts`).
 */

export type SpacesCall = Exclude<keyof SpacesZekeApi, "spaces" | "onSpacesChanged">;

export interface SpacesCallRecord {
  readonly name: SpacesCall;
  readonly args: ReadonlyArray<unknown>;
}

export interface FakeSpacesOptions {
  readonly spaces?: SpacesViewEncoded;
  /** Each Space's details as the server has them; a Space not here stays loading. */
  readonly spaceHomes?: Readonly<Record<string, SpaceDetailsEncoded>>;
  /** What `createSpace` answers instead of making one. */
  readonly createSpaceAnswer?: Awaited<ReturnType<SpacesZekeApi["createSpace"]>>;
  /** What every Space action (update, delete, members, leave) answers instead of doing it. */
  readonly spaceActionAnswer?: { readonly status: "error"; readonly message: string };
  /** `createSpace` answers only once this settles (a slow server). */
  readonly createSpaceWaitsFor?: Promise<unknown>;
}

const at = "2026-12-11T10:00:00.000Z";

export const emptySpaces: SpacesViewEncoded = { _tag: "SpacesView", workspace: null };

/** A Space's details: Ada's own, she edits, unless `extra` says otherwise. */
export const fakeSpaceDetails = (
  id: string,
  name: string,
  extra: Partial<SpaceDetailsEncoded> = {},
): SpaceDetailsEncoded => ({
  _tag: "SpaceDetails",
  id,
  name,
  description: null,
  createdBy: "ada-id",
  role: "edit",
  canDelete: true,
  memberCount: 1,
  createdAt: at,
  updatedAt: at,
  members: [{ userId: "ada-id", name: "Ada Lovelace", image: null, role: "edit" }],
  ...extra,
});

/** A Space as the list has it, from its details. */
export const fakeSpaceSummary = (
  id: string,
  name: string,
  extra: Partial<SpaceDetailsEncoded> = {},
) => {
  const { members: _members, _tag, ...rest } = fakeSpaceDetails(id, name, extra);
  return { _tag: "SpaceSummary" as const, ...rest };
};

/** A workspace view of Spaces for Ada in Engine, with `spaces` listed and no home open. */
export const adaSpaces = (
  spaces: ReadonlyArray<ReturnType<typeof fakeSpaceSummary>>,
  extra: Partial<NonNullable<SpacesViewEncoded["workspace"]>> = {},
): SpacesViewEncoded => ({
  _tag: "SpacesView",
  workspace: {
    accountId: "ada-id",
    workspaceId: "w-engine",
    spaces,
    status: "loaded",
    fromCache: false,
    reloading: false,
    error: null,
    homes: [],
    hereNow: [],
    ...extra,
  },
});

export function fakeSpacesApi(options: FakeSpacesOptions) {
  let view = options.spaces ?? emptySpaces;
  const listeners = new Set<(view: SpacesViewEncoded) => void>();
  const spaceCalls: Array<SpacesCallRecord> = [];
  const homes = new Map(Object.entries(options.spaceHomes ?? {}));
  let created = 0;

  const pushSpaces = (next: SpacesViewEncoded) => {
    view = next;
    for (const listener of listeners) listener(next);
  };
  type Workspace = NonNullable<SpacesViewEncoded["workspace"]>;
  const change = (edit: (workspace: Workspace) => Workspace) => {
    const workspace = view.workspace;
    if (workspace !== null) pushSpaces({ ...view, workspace: edit(workspace) });
  };
  const showHome = (spaceId: string) =>
    change((workspace) => {
      const held = homes.get(spaceId);
      const home = {
        spaceId,
        details: held ?? null,
        status: held === undefined ? ("loading" as const) : ("loaded" as const),
        fromCache: false,
        reloading: false,
        error: null,
        gone: false,
      };
      return {
        ...workspace,
        homes: [...workspace.homes.filter((each) => each.spaceId !== spaceId), home],
      };
    });
  const record = (name: SpacesCall, args: ReadonlyArray<unknown>) =>
    spaceCalls.push({ name, args });

  /** The Space's details changed by `edit`, in its home and the list. */
  const changeDetails = (
    spaceId: string,
    edit: (details: SpaceDetailsEncoded) => SpaceDetailsEncoded,
  ): Awaited<ReturnType<SpacesZekeApi["updateSpace"]>> => {
    if (options.spaceActionAnswer !== undefined) return options.spaceActionAnswer;
    const held = homes.get(spaceId);
    if (held === undefined)
      return { status: "error", message: "This Space is not available any more." };
    const edited = edit(held);
    const details = { ...edited, memberCount: edited.members.length };
    homes.set(spaceId, details);
    const { members: _members, _tag, ...summary } = details;
    change((workspace) => ({
      ...workspace,
      spaces: workspace.spaces.map((space) =>
        space.id === spaceId ? { _tag: "SpaceSummary", ...summary } : space,
      ),
      homes: workspace.homes.map((home) =>
        home.spaceId === spaceId ? { ...home, details } : home,
      ),
    }));
    return { status: "done", value: details };
  };
  /** The person is not in the Space any more: out of the list, its home gone. */
  const goAway = (spaceId: string): Awaited<ReturnType<SpacesZekeApi["leaveSpace"]>> => {
    if (options.spaceActionAnswer !== undefined) return options.spaceActionAnswer;
    homes.delete(spaceId);
    change((workspace) => ({
      ...workspace,
      spaces: workspace.spaces.filter((space) => space.id !== spaceId),
      homes: workspace.homes.map((home) =>
        home.spaceId === spaceId ? { ...home, gone: true } : home,
      ),
    }));
    return { status: "done", value: null };
  };

  const api: SpacesZekeApi = {
    spaces: () => Promise.resolve(view),
    onSpacesChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refreshSpaces: (...args) => {
      record("refreshSpaces", args);
      return Promise.resolve(view);
    },
    openSpaceHome: (...args) => {
      record("openSpaceHome", args);
      showHome(args[2]);
      return Promise.resolve();
    },
    createSpace: async (...args) => {
      record("createSpace", args);
      await options.createSpaceWaitsFor;
      if (options.createSpaceAnswer !== undefined) {
        return Promise.resolve(options.createSpaceAnswer);
      }
      created += 1;
      const request = args[2];
      const id = `70000000-0000-4000-8000-${String(created).padStart(12, "0")}`;
      const details = fakeSpaceDetails(id, request.name, {
        description: request.description,
        memberCount: 1 + request.memberIds.length,
      });
      homes.set(id, details);
      change((workspace) => ({
        ...workspace,
        spaces: [...workspace.spaces, fakeSpaceSummary(id, request.name)],
      }));
      return Promise.resolve({ status: "done", value: details });
    },
    updateSpace: (...args) => {
      record("updateSpace", args);
      const [, , spaceId, edit] = args;
      return Promise.resolve(changeDetails(spaceId, (details) => ({ ...details, ...edit })));
    },
    deleteSpace: (...args) => {
      record("deleteSpace", args);
      return Promise.resolve(goAway(args[2]));
    },
    setSpaceMember: (...args) => {
      record("setSpaceMember", args);
      const [, , spaceId, userId, role] = args;
      return Promise.resolve(
        changeDetails(spaceId, (details) => ({
          ...details,
          members: details.members.some((member) => member.userId === userId)
            ? details.members.map((member) =>
                member.userId === userId ? { ...member, role } : member,
              )
            : [...details.members, { userId, name: userId, image: null, role }],
        })),
      );
    },
    removeSpaceMember: (...args) => {
      record("removeSpaceMember", args);
      const [, , spaceId, userId] = args;
      return Promise.resolve(
        changeDetails(spaceId, (details) => ({
          ...details,
          members: details.members.filter((member) => member.userId !== userId),
        })),
      );
    },
    leaveSpace: (...args) => {
      record("leaveSpace", args);
      return Promise.resolve(goAway(args[2]));
    },
  };
  return { api, spaceCalls, pushSpaces };
}
