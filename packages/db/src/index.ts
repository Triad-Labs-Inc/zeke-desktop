// The only way into the database. Export operations, never tables: every
// operation that touches workspace data checks the workspace itself (AGENTS.md
// design decision 1), so the raw tables in `schema.ts` stay private to this
// package. Add an export only when code outside the package needs it.
export { Database, DatabaseError, makeDatabase } from "./Database.ts";
export { localDatabase, localDatabaseUrl } from "./localDatabase.ts";
export { recordHealthCheck } from "./recordHealthCheck.ts";
