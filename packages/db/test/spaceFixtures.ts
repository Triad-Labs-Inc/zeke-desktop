import { Effect } from "effect";
import {
  createWorkspace,
  findDocAccess,
  findSpaceAccess,
  findWorkspaceMember,
} from "../src/index.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { insertUser } from "./testDatabase.ts";

/**
 * A workspace owned by a new user, with helpers to add members and read
 * their workspace, Space and doc access as the Space tests need them.
 */
export const makeSpaceTeam = (name: string) =>
  Effect.gen(function* () {
    const owner = yield* insertUser("Owner");
    const workspace = yield* createWorkspace({ name, userId: owner });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const add = (userName: string, role: "admin" | "member" | "guest" = "member") =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
        return userId;
      });
    const spaceOf = (userId: string, spaceId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findSpaceAccess(member, spaceId));
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    return { workspaceId: workspace.id, owner, memberOf, add, spaceOf, docOf };
  });
