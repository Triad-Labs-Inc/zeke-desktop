import type { AgentTool } from "./agentTool.ts";
import { createItem } from "./tools/createItem.ts";
import { editDoc } from "./tools/editDoc.ts";
import { editSheets } from "./tools/editSheets.ts";
import { editSlides } from "./tools/editSlides.ts";
import { editWhiteboard } from "./tools/editWhiteboard.ts";
import { listChannels } from "./tools/listChannels.ts";
import { listMembers } from "./tools/listMembers.ts";
import { listSpaceItems } from "./tools/listSpaceItems.ts";
import { listSpaces } from "./tools/listSpaces.ts";
import { listWorkspaces } from "./tools/listWorkspaces.ts";
import { readChannel } from "./tools/readChannel.ts";
import { readDoc } from "./tools/readDoc.ts";
import { readSheets } from "./tools/readSheets.ts";
import { readSlides } from "./tools/readSlides.ts";
import { readWhiteboard } from "./tools/readWhiteboard.ts";
import { searchMessages } from "./tools/searchMessages.ts";
import { sendMessage } from "./tools/sendMessage.ts";

/** Every tool the MCP server offers, in the order apps list them. */
export const agentTools: ReadonlyArray<AgentTool> = [
  listWorkspaces,
  listChannels,
  listMembers,
  searchMessages,
  readChannel,
  sendMessage,
  listSpaces,
  listSpaceItems,
  readDoc,
  readSlides,
  readSheets,
  readWhiteboard,
  createItem,
  editDoc,
  editSlides,
  editSheets,
  editWhiteboard,
];
