import { SpaceDetails, SpaceSummary } from "@zeke/shared";
import { Schema } from "effect";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction, jsonColumn, unusableOnFailure } from "./cacheSql.ts";

/**
 * The statements on a cache file's Space tables (layout 28, in
 * `cacheMigrations.ts`), apart from `cacheDatabase.ts` like `cacheDocs.ts`.
 * Synchronous, and throwing on any problem; `Cache.ts` decides what a
 * failure means.
 *
 * - The list (`space_lists`): what the server last listed of the person's
 *   Spaces in a workspace, one JSON row replaced whole.
 * - A Space's home (`space_homes`): its details as last read, one JSON
 *   row; a Space the list no longer has loses its home with the next
 *   saved list.
 *
 * Values go in as bound parameters only; nothing here puts a value in an
 * error.
 */

/** A workspace's Spaces, as last listed. */
export interface CachedSpaceList {
  readonly spaces: ReadonlyArray<SpaceSummary>;
}

const decodeSpaces = unusableOnFailure(Schema.decodeUnknownSync(Schema.Array(SpaceSummary)));
const decodeDetails = unusableOnFailure(Schema.decodeUnknownSync(SpaceDetails));
const encodeSpaces = Schema.encodeSync(Schema.Array(SpaceSummary));
const encodeDetails = Schema.encodeSync(SpaceDetails);

export const makeSpaceRows = (database: DatabaseSync) => {
  const statements = {
    list: database.prepare("SELECT spaces FROM space_lists WHERE workspace_id = ?"),
    saveList: database.prepare(
      `INSERT INTO space_lists (workspace_id, spaces) VALUES (?, ?)
       ON CONFLICT (workspace_id) DO UPDATE SET spaces = excluded.spaces`,
    ),
    // The homes of Spaces the list (a JSON array of ids) no longer has: the person left, or it is gone.
    deleteUnlistedHomes: database.prepare(
      `DELETE FROM space_homes WHERE workspace_id = ?
         AND space_id NOT IN (SELECT value FROM json_each(?))`,
    ),
    home: database.prepare(
      "SELECT details FROM space_homes WHERE workspace_id = ? AND space_id = ?",
    ),
    saveHome: database.prepare(
      `INSERT INTO space_homes (workspace_id, space_id, details) VALUES (?, ?, ?)
       ON CONFLICT (workspace_id, space_id) DO UPDATE SET details = excluded.details`,
    ),
    deleteHome: database.prepare("DELETE FROM space_homes WHERE workspace_id = ? AND space_id = ?"),
    deleteListOf: database.prepare("DELETE FROM space_lists WHERE workspace_id = ?"),
    deleteHomesOf: database.prepare("DELETE FROM space_homes WHERE workspace_id = ?"),
  };

  return {
    /** The workspace's Spaces as last saved, or `undefined` when none were. */
    spaceList: (workspaceId: string): CachedSpaceList | undefined => {
      const row = statements.list.get(workspaceId);
      return row === undefined ? undefined : { spaces: decodeSpaces(jsonColumn(row["spaces"])) };
    },

    /**
     * Makes the workspace's list exactly `list`, in its order, in one
     * transaction, and takes away the homes of Spaces not in it. Returns
     * whether it took any.
     */
    saveSpaceList: (workspaceId: string, list: CachedSpaceList): boolean =>
      inTransaction(database, () => {
        statements.saveList.run(workspaceId, JSON.stringify(encodeSpaces(list.spaces)));
        const ids = JSON.stringify(list.spaces.map((space) => space.id));
        return Number(statements.deleteUnlistedHomes.run(workspaceId, ids).changes) > 0;
      }),

    /** The Space's details as last saved, or `undefined` when none were. */
    spaceHome: (workspaceId: string, spaceId: string): SpaceDetails | undefined => {
      const row = statements.home.get(workspaceId, spaceId);
      return row === undefined ? undefined : decodeDetails(jsonColumn(row["details"]));
    },

    /** Makes the Space's home exactly `details`. */
    saveSpaceHome: (workspaceId: string, spaceId: string, details: SpaceDetails) => {
      statements.saveHome.run(workspaceId, spaceId, JSON.stringify(encodeDetails(details)));
    },

    /** Takes away the Space's home: the person is not in it any more. Returns whether there was one. */
    forgetSpaceHome: (workspaceId: string, spaceId: string): boolean =>
      Number(statements.deleteHome.run(workspaceId, spaceId).changes) > 0,

    /** Takes away everything of the workspace's Spaces. Inside the caller's transaction. */
    deleteWorkspaceSpaces: (workspaceId: string) => {
      statements.deleteListOf.run(workspaceId);
      statements.deleteHomesOf.run(workspaceId);
    },
  };
};
