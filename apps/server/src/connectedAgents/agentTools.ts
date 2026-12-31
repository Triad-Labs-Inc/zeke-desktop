import type { AgentTool } from "./agentTool.ts";
import { listChannels } from "./tools/listChannels.ts";
import { listMembers } from "./tools/listMembers.ts";
import { listWorkspaces } from "./tools/listWorkspaces.ts";
import { readChannel } from "./tools/readChannel.ts";
import { searchMessages } from "./tools/searchMessages.ts";

/** Every tool the MCP server offers, in the order apps list them. */
export const agentTools: ReadonlyArray<AgentTool> = [
  listWorkspaces,
  listChannels,
  listMembers,
  searchMessages,
  readChannel,
];
