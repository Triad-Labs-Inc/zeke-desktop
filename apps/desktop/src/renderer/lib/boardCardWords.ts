import type { BoardCardBody } from "@zeke/board-editor";
import {
  boardCardOf as cardOf,
  type BoardCardMoment,
  type BoardCardNames,
} from "@zeke/board-editor/cardContents";
import type { BoardCardAnswer } from "../../whiteboardIpc.ts";
import { relativeTime } from "./relativeTime.ts";

/** What to draw for `answer`, with times as this window writes them. */
export const boardCardOf = (
  answer: BoardCardAnswer | null,
  partBody: BoardCardBody,
  names: BoardCardNames,
  moment: Omit<BoardCardMoment, "ago">,
) => cardOf(answer, partBody, names, { ...moment, ago: relativeTime });
