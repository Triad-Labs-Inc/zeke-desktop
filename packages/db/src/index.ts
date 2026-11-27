// The only way into the database. Export operations, never tables: every
// operation that touches workspace data checks the workspace itself (AGENTS.md
// design decision 1), so the raw tables in `schema.ts` stay private to this
// package. So does the Drizzle client: `makeDatabase` keeps it in a private
// map, and `drizzleOf` and `toDatabaseError` in `Database.ts` are for this
// package's operations and are not exported here. `makeAuthDatabase` hands
// Better Auth its own storage as an opaque Layer over the auth tables only.
//
// The isolation check is `findWorkspaceMember` in `workspaces.ts`, and it is
// the only way to get a `WorkspaceMember`, whose class is not exported. An
// operation that touches a workspace's data takes a `WorkspaceMember`, never
// a bare workspace id.
//
// `@zeke/db/testing` (`testing.ts`) is a separate entry for tests only.
//
// Add an export only when code outside the package needs it, and add its
// name to `test/exports.test.ts`.
export { Database, DatabaseError, makeDatabase } from "./Database.ts";
export { localDatabase, localDatabaseUrl } from "./localDatabase.ts";
export { checkDatabase } from "./checkDatabase.ts";
export { makeAuthDatabase } from "./authDatabase.ts";
export {
  createWorkspace,
  findWorkspaceMember,
  listWorkspacesOf,
  NotAWorkspaceMember,
  renameWorkspace,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";
