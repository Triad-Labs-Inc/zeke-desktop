import {
  Doc,
  DocDetails,
  docSpacePlacePath,
  SpaceDetails,
  spaceDocsPath,
  spaceMemberPath,
  spaceMembersPath,
  workspaceSpacesPath,
} from "@zeke/shared";
import { type DocKind, docKinds, withDocKinds } from "@zeke/shared/docRules";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import { remove, send } from "./testDocRoutes.ts";
import { expectJson, type Team, withTeam } from "./testRoutes.ts";

/** Requests and fixtures the Space route tests (`spaceRoutes*.test.ts`, `spaceDocRoom.test.ts`) share. */

/** Every kind, as a client that opens decks and workbooks asks. */
export const allKinds: ReadonlyArray<DocKind> = docKinds;

export const withAllKinds = (path: string) => withDocKinds(path, allKinds);

export const createSpace = (team: Team, session: TestSession, name: string) =>
  Effect.flatMap(
    send(team, session, "POST", workspaceSpacesPath(team.workspaceId), { name }),
    (answer) => expectJson(answer, 200, SpaceDetails),
  );

export const setMember = (
  team: Team,
  session: TestSession,
  spaceId: string,
  userId: string,
  role: "view" | "comment" | "edit",
) => send(team, session, "POST", spaceMembersPath(team.workspaceId, spaceId), { userId, role });

export const memberSet = (
  team: Team,
  session: TestSession,
  spaceId: string,
  userId: string,
  role: "view" | "comment" | "edit",
) =>
  Effect.flatMap(setMember(team, session, spaceId, userId, role), (answer) =>
    expectJson(answer, 200, SpaceDetails),
  );

export const removeMember = (team: Team, session: TestSession, spaceId: string, userId: string) =>
  remove(team, session, spaceMemberPath(team.workspaceId, spaceId, userId));

export const createSpaceDoc = (
  team: Team,
  session: TestSession,
  spaceId: string,
  body: { readonly title?: string; readonly kind?: DocKind } = {},
) =>
  Effect.flatMap(
    send(team, session, "POST", spaceDocsPath(team.workspaceId, spaceId), body),
    (answer) => expectJson(answer, 200, Doc),
  );

export const moveToSpace = (team: Team, session: TestSession, docId: string, spaceId: string) =>
  send(team, session, "PUT", docSpacePlacePath(team.workspaceId, docId), { spaceId });

export const movedToSpace = (team: Team, session: TestSession, docId: string, spaceId: string) =>
  Effect.flatMap(moveToSpace(team, session, docId, spaceId), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

/** Every role change the routes told a doc's room since the last call, emptied. */
export const accessToldTo = (team: Team) =>
  team.recordedDocRooms.accessChanges
    .splice(0)
    .flatMap((entry) => entry.changes.roles.map((change) => ({ docId: entry.docId, ...change })));

/** The team plus one person for each Space role, and the Space Linus made. */
export const withSpace = <A, E>(
  use: (
    team: Team,
    people: {
      readonly creator: TestSession;
      readonly editor: TestSession;
      readonly commenter: TestSession;
      readonly viewer: TestSession;
      readonly outsider: TestSession;
    },
    spaceId: string,
  ) => Effect.Effect<A, E>,
) =>
  withTeam((team) =>
    Effect.gen(function* () {
      const editor = yield* team.signIn("Edda");
      const commenter = yield* team.signIn("Cora");
      const viewer = yield* team.signIn("Vic");
      const outsider = yield* team.signIn("Nell");
      for (const session of [editor, commenter, viewer, outsider]) {
        yield* team.add(session, "member");
      }
      const space = yield* createSpace(team, team.linus, "Engineering");
      yield* memberSet(team, team.linus, space.id, editor.user.id, "edit");
      yield* memberSet(team, team.linus, space.id, commenter.user.id, "comment");
      yield* memberSet(team, team.linus, space.id, viewer.user.id, "view");
      team.recordedDocRooms.accessChanges.splice(0);
      return yield* use(
        team,
        { creator: team.linus, editor, commenter, viewer, outsider },
        space.id,
      );
    }),
  );

/** Orders `[userId, role]` pairs by user, to compare what the rooms were told. */
export const byUserId = (
  first: ReadonlyArray<string | null>,
  second: ReadonlyArray<string | null>,
): number => String(first[0]).localeCompare(String(second[0]));
