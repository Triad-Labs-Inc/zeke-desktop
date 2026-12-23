import type { RunTarget, StudioScope } from "@zeke/shared";
import type { StudioBoardAskRequest } from "../../studioIpc.ts";
import {
  makeClientRequestId,
  sameStudioScope,
  type StudioApiProvider,
  type StudioStoreActions,
  type StudioStoreSlice,
} from "./studioStoreTypes.ts";

/**
 * Asking an agent for work from an open whiteboard: an ordinary run in the
 * chat beside it, or in a new one. What waits in the message box stays there.
 */

export interface StudioBoardAskInput {
  readonly board: StudioBoardAskRequest;
  readonly words: string;
  readonly target: RunTarget;
  /** The chat it goes to; `null` for a new one. */
  readonly chatId: string | null;
}

export type StudioBoardAskAnswer =
  { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly message: string };

const elsewhere = "The workspace changed, so nothing was asked. Open the whiteboard again.";
const notAsked = "Could not ask. Try again.";

export const createStudioBoardAskActions = (deps: {
  readonly getApi: StudioApiProvider;
  readonly get: () => StudioStoreSlice;
}): Pick<StudioStoreActions, "askAboutBoard"> => ({
  askAboutBoard: async (
    { board, words, target, chatId },
    boardScope,
  ): Promise<StudioBoardAskAnswer> => {
    const api = deps.getApi();
    const { scope, scopeGeneration, selectedChatId, activeView, chats, libraryFiles, projects } =
      deps.get();
    if (api === undefined || !sameScope(scope, boardScope)) {
      return { ok: false, message: elsewhere };
    }
    const expectedScope = boardScope;
    const isHere = () => deps.get().scopeGeneration === scopeGeneration;
    /** The project of the chat beside the board, or of the board itself. */
    const projectOf = () => {
      const beside =
        activeView === "chats"
          ? chats.find(({ chat }) => chat.chatId === selectedChatId)?.chat.projectId
          : undefined;
      const wanted =
        beside ?? libraryFiles.find(({ fileId }) => fileId === board.fileId)?.projectId ?? null;
      return projects.some(({ projectId }) => projectId === wanted) ? wanted : null;
    };
    try {
      let askedIn = chatId;
      if (askedIn === null) {
        const created = await api.createStudioChat({
          lastTarget: target,
          projectId: projectOf(),
          expectedScope,
        });
        if (!created.ok) return { ok: false, message: created.message };
        askedIn = created.data.chatId;
      }
      const started = await api.startStudioRun({
        chatId: askedIn,
        clientRequestId: makeClientRequestId(),
        prompt: words,
        target,
        board,
        expectedScope,
      });
      if (!started.ok) {
        // Nothing was said in the new chat, so it is not left behind empty.
        if (chatId === null) await api.deleteStudioChat(askedIn, expectedScope);
        return { ok: false, message: started.message };
      }
      const now = deps.get();
      const stayed = now.selectedChatId === selectedChatId && now.activeView === activeView;
      if (isHere() && stayed && (askedIn !== selectedChatId || activeView !== "chats")) {
        await now.actions.selectChat(askedIn);
      }
      return { ok: true, runId: started.data.run.runId };
    } catch {
      return { ok: false, message: notAsked };
    }
  },
});

const sameScope = (scope: StudioScope | null, boardScope: StudioScope) =>
  scope !== null && sameStudioScope(scope, boardScope);
