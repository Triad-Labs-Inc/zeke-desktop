import { buildAndFixApps } from "./connectionDirectory/buildAndFix.ts";
import { customerApps } from "./connectionDirectory/customers.ts";
import { type DirectoryApp, isListedApp } from "./connectionDirectory/directoryApp.ts";
import { meetingAndResearchApps } from "./connectionDirectory/meetingsAndResearch.ts";
import { planAndWriteApps } from "./connectionDirectory/planAndWrite.ts";

/**
 * The apps Zeke knows for Settings › Connections: how to reach each, and what
 * it is for. Each app's tools and their groups come from the MCP server itself
 * via standard MCP tool annotations once connected.
 *
 * People are offered all that Zeke can sign in to. Before adding one, check that
 * its server's OAuth metadata has a `registration_endpoint` and S256, and that its
 * maker doesn't let in only its own list of clients. Once somebody signed in and had
 * an agent use a tool of each group, change its `state` to
 * `{ kind: "ready", checkedIn: "<month and year>" }`.
 */
export const connectionDirectory: ReadonlyArray<DirectoryApp> = [
  ...planAndWriteApps,
  ...buildAndFixApps,
  ...customerApps,
  ...meetingAndResearchApps,
];

/** Those people can connect. */
export const listedApps: ReadonlyArray<DirectoryApp> = connectionDirectory.filter(isListedApp);
