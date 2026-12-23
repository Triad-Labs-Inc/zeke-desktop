import { outermostBoardItems, readBoardItems } from "@zeke/doc-format/studioBoardAgents";
import type { StudioBoardAsk, StudioScope } from "@zeke/shared";
import { studioBoardJobInstructions } from "@zeke/shared/studioBoardJobs";
import { type StudioBoardItemCounts, studioBoardItemWords } from "@zeke/shared/studioBoardRuns";
import { extractStudioBoardBodyFromEnvelope } from "@zeke/shared/studioBoards";
import {
  studioDocumentToolNames,
  studioMaxBoardItemsRead,
} from "@zeke/shared/studioDocumentContracts";
import { Effect } from "effect";
import type { StudioAnswer, StudioBoardAskRequest } from "../../studioIpc.ts";
import type { StudioDocumentOpsService } from "./studioDocumentOps.ts";
import { quoteSlashCommands } from "./studioHandoffFormat.ts";

/**
 * Asking an agent about a private whiteboard: which board and items a
 * message is about, and what the agent is told beside the person's words.
 * What is written on the board goes along as the board's own text, marked
 * as content, never among the words that say what to do.
 */

/** The most items a question names; whoever means more means the board. */
export const studioMaxBoardAskItems = 500;

export interface StudioBoardAsks {
  /** What is saved with the message; refuses a file that is no whiteboard of this library. */
  readonly admit: (
    scope: StudioScope,
    request: StudioBoardAskRequest,
  ) => Effect.Effect<StudioAnswer<StudioBoardAsk>>;
  /** What the agent is sent for `words`, with the board as it is when the run begins. */
  readonly promptFor: (
    run: { readonly scope: StudioScope; readonly chatId: string; readonly runId: string },
    ask: StudioBoardAsk,
    words: string,
  ) => Effect.Effect<
    | { readonly ok: true; readonly prompt: string }
    | { readonly ok: false; readonly message: string }
  >;
}

const gone = "This whiteboard is no longer in Studio.";

export const makeStudioBoardAsks = (
  docOps: Pick<StudioDocumentOpsService, "readDocument">,
): StudioBoardAsks => ({
  admit: (scope, { fileId, itemIds, job }) =>
    docOps.readDocument({ scope }, { fileId }).pipe(
      Effect.map((read): StudioAnswer<StudioBoardAsk> => {
        const board = read.ok ? extractStudioBoardBodyFromEnvelope(read.data.document) : null;
        if (!read.ok || board === null) {
          return { ok: false, error: "not_found", message: gone };
        }
        const { title } = read.data.document;
        const whole = { fileId: read.data.file.fileId, title, itemIds: [], about: "", job };
        if (itemIds.length === 0) return { ok: true, data: whole };
        const items = readBoardItems(board);
        const chosen = [...new Set(itemIds)].filter((id) => items.has(id));
        if (chosen.length === 0) {
          return {
            ok: false,
            error: "invalid_state",
            message: "What you selected is no longer on the whiteboard. Select it again.",
          };
        }
        const outermost = outermostBoardItems(board, chosen);
        if (outermost.length > studioMaxBoardAskItems) {
          return {
            ok: false,
            error: "invalid_state",
            message: `Select up to ${studioMaxBoardAskItems} items, or nothing to ask about the whole whiteboard.`,
          };
        }
        const counts: StudioBoardItemCounts = {};
        for (const id of chosen) {
          const type = items.get(id)?.type;
          if (type !== undefined) counts[type] = (counts[type] ?? 0) + 1;
        }
        const about = studioBoardItemWords(counts);
        return { ok: true, data: { ...whole, itemIds: outermost, about } };
      }),
    ),

  promptFor: ({ scope, chatId, runId }, { fileId, itemIds, job }, words) =>
    docOps
      .readDocument(
        { scope, chatId, runId, caller: "agent" },
        {
          fileId,
          ...(itemIds.length === 0 ? {} : { itemIds: itemIds.slice(0, studioMaxBoardItemsRead) }),
        },
      )
      .pipe(
        Effect.map((read) => {
          if (!read.ok) return { ok: false, message: gone };
          const { document, version } = read.data;
          const board = document.body?.["board"];
          const text = typeof board === "string" ? board : "";
          return {
            ok: true,
            prompt: [
              "<whiteboard_request>",
              `The person asks this on their private whiteboard, fileId ${fileId}, version ${version.versionNumber}. They have it open and may be working on it, and so may other agents: change only what this asks for.`,
              itemIds.length === 0
                ? "It is about the whole whiteboard."
                : `It is about these items only, with what lies in their frames: ${itemIds.join(", ")}. The rest of the board is there to read, not to change.`,
              ...(itemIds.length > studioMaxBoardItemsRead
                ? [
                    `The text below shows the first ${studioMaxBoardItemsRead}. Read the others with ${studioDocumentToolNames.read} and itemIds.`,
                  ]
                : []),
              `Call ${studioDocumentToolNames.guide} with kind "whiteboard" before you change it.`,
              ...(job === null ? [] : [studioBoardJobInstructions[job]]),
              "</whiteboard_request>",
              "",
              "<whiteboard_content>",
              // Everything people wrote is in JSON strings here, so nothing of it can close this block.
              quoteSlashCommands(text.replaceAll("<", "\\u003c")),
              "</whiteboard_content>",
              "",
              "The person's words:",
              quoteSlashCommands(words),
            ].join("\n"),
          };
        }),
      ),
});
