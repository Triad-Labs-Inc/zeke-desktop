import { buildAndFixApps } from "./connectionDirectory/buildAndFix.ts";
import { customerApps } from "./connectionDirectory/customers.ts";
import { type DirectoryApp, isReadyApp } from "./connectionDirectory/directoryApp.ts";
import { meetingAndResearchApps } from "./connectionDirectory/meetingsAndResearch.ts";
import { planAndWriteApps } from "./connectionDirectory/planAndWrite.ts";

/**
 * The apps Zeke knows for Settings › Connections: how to reach each, and what
 * its tools do. Zeke sorts each tool itself; an app's own hints never do.
 *
 * People are only offered the ready ones. To make one ready, start a development
 * run with `ZEKE_TRY_UNCHECKED_APPS=1`, sign in, have an agent use a tool of each
 * group, add the tools the app turned out to have, and change its `state` to
 * `{ kind: "ready", checkedIn: "<month and year>" }`.
 */
export const connectionDirectory: ReadonlyArray<DirectoryApp> = [
  ...planAndWriteApps,
  ...buildAndFixApps,
  ...customerApps,
  ...meetingAndResearchApps,
];

export const readyApps: ReadonlyArray<DirectoryApp> = connectionDirectory.filter(isReadyApp);
