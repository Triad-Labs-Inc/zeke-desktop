import type { BoardPerson } from "@zeke/board-editor";
import { docPresenceColorOf, docPresenceName } from "@zeke/shared/docPresence";
import type { DocRemoteCursor } from "@zeke/shared/docSyncProtocol";

// Who else is where on a whiteboard. The others' places live in memory only
// (the open doc's cursor store), never in the cache.

const peopleByCursors = new WeakMap<
  ReadonlyMap<string, DocRemoteCursor>,
  ReadonlyArray<BoardPerson>
>();

/**
 * The others on the board, oldest first, from the open doc's cursors by
 * connection; the same array for the same map, so a store's reader renders
 * only when the cursors change.
 */
export function boardPeopleOf(
  cursors: ReadonlyMap<string, DocRemoteCursor>,
): ReadonlyArray<BoardPerson> {
  const known = peopleByCursors.get(cursors);
  if (known !== undefined) {
    return known;
  }
  const people = [...cursors.values()].flatMap(
    ({ connectionId, userId, name, board }): ReadonlyArray<BoardPerson> =>
      board === undefined
        ? []
        : [
            {
              id: connectionId,
              name: docPresenceName(name),
              color: docPresenceColorOf(userId).strong,
              cursor: board,
            },
          ],
  );
  peopleByCursors.set(cursors, people);
  return people;
}

/** The connections of `userId` with a place on the board to go to: a pointer, or something selected. */
export const boardConnectionsOf = (
  cursors: ReadonlyMap<string, DocRemoteCursor>,
  userId: string,
): ReadonlyArray<string> =>
  [...cursors.values()].flatMap(({ connectionId, userId: of, board }) =>
    of === userId && board !== undefined && (board.pointer !== null || board.itemIds.length > 0)
      ? [connectionId]
      : [],
  );
