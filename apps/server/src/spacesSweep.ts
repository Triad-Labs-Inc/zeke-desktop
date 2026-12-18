import type { SpaceEditorPromoted } from "@zeke/db";
import { Effect } from "effect";
import { DocRooms, docRoomsAtOnce } from "./DocRooms.ts";
import { docRoomsToldPerPerson } from "./Docs.ts";
import { Rooms } from "./Rooms.ts";
import type { Spaces } from "./Spaces.ts";
import type { SweepBudget } from "./sweepBudget.ts";

/**
 * The hourly Spaces sweep (`Spaces.sweep`, `sweepSpacesWithoutEditor`),
 * run from the Cron Trigger last of the sweeps (`Server.ts`): Spaces left
 * with active members but no active editor get one, and their rooms hear
 * of it.
 *
 * The notices are awaited and come from what the run's `budget`
 * (`sweepBudget.ts`) has left, spent before each call: one `DocsChanged`
 * and one `SpacesChanged` per Space for its active members (who alone are
 * in it), then one call per document's room,
 * at most {@link docRoomsToldPerPerson} a Space. What the budget leaves
 * out, the rooms' check deadline and the next list read catch.
 *
 * The rooms hear the promoted member's `edit` without reading roles again:
 * in a Space, membership is the whole rule (`roleFor`), so the promotion
 * the sweep's own transaction wrote is their role on every document there
 * at its `readAtMicros`. No other role changed.
 */

/** Tells the rooms what {@link Spaces.sweep} promoted, within `budget`. */
export const tellSweepSpacesPromoted = (
  promoted: ReadonlyArray<SpaceEditorPromoted>,
  budget: SweepBudget,
) =>
  Effect.gen(function* () {
    const rooms = yield* Rooms;
    const docRooms = yield* DocRooms;
    for (const space of promoted) {
      if (budget.left() < 1) {
        return;
      }
      budget.spend(1);
      yield* rooms.tell(space.workspaceId, {
        kind: "DocsChanged",
        userIds: space.affectedUserIds,
      });
      if (budget.left() < 1) {
        return;
      }
      budget.spend(1);
      yield* rooms.tell(space.workspaceId, {
        kind: "SpacesChanged",
        userIds: space.affectedUserIds,
      });
      const docIds = space.docIds.slice(0, Math.min(docRoomsToldPerPerson, budget.left()));
      budget.spend(docIds.length);
      yield* Effect.forEach(
        docIds,
        (docId) =>
          docRooms.accessChanged(docId, {
            readAtMicros: space.readAtMicros,
            roles: [{ userId: space.promotedUserId, role: "edit" }],
          }),
        { concurrency: docRoomsAtOnce, discard: true },
      );
    }
  });

/** The hourly Spaces sweep with its notices, from what `budget` has left. */
export const spacesSweep = (spaces: Spaces["Service"], budget: SweepBudget) =>
  spaces.sweep.pipe(Effect.flatMap((promoted) => tellSweepSpacesPromoted(promoted, budget)));

/** The most abandoned publishes one hourly run drops, each one a call to its room. */
const abandonedPublishesPerRun = 100;

/**
 * The hourly sweep of abandoned Space publishes (`Spaces.sweepAbandonedPublishes`):
 * publishes left unfinished for a day, anyone's, are dropped and their
 * rooms wiped (`DocRooms.docDeleted`, which leaves a room it cannot reach
 * to the doc projection queue). It drops only as many as the run's
 * `budget` has calls left for, so no dropped publish's room goes unwiped;
 * the rest wait for the next run.
 */
export const abandonedPublishesSweep = (spaces: Spaces["Service"], budget: SweepBudget) =>
  Effect.gen(function* () {
    const limit = Math.min(abandonedPublishesPerRun, budget.left());
    if (limit < 1) {
      return;
    }
    const docIds = yield* spaces.sweepAbandonedPublishes(limit);
    budget.spend(docIds.length);
    const docRooms = yield* DocRooms;
    yield* Effect.forEach(docIds, (docId) => docRooms.docDeleted(docId), {
      concurrency: docRoomsAtOnce,
      discard: true,
    });
  });
