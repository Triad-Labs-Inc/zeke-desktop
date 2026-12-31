import { cleanThreadLabel } from "@zeke/shared/agentText";
import { Effect } from "effect";
import { defineConnectionTool, settingsOf } from "../agentTool.ts";

export const listWorkspaces = defineConnectionTool({
  name: "list_workspaces",
  title: "List workspaces",
  description:
    "List the Zeke workspaces you can use, with their IDs. Start here: every other tool needs a workspace's ID, and there is no current workspace.",
  run: ({ connection, reads }) =>
    Effect.map(reads.workspaces(connection), ({ usable, hasOthers }) => ({
      workspaces: usable.map(({ id, name }) => ({ id, name: cleanThreadLabel(name, "Untitled") })),
      ...(hasOthers
        ? {
            hint: `The person is in other workspaces that you can't use. They choose which you can in ${settingsOf(connection)} in Zeke, unless an admin turned off connected agents there. Where they were turned off and on again, the person has to press Allow there first.`,
          }
        : {}),
    })),
});
