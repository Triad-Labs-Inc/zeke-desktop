import type { BoardAsk, BoardEditorHandle, BoardSelected } from "@zeke/board-editor";
import type { StudioScope } from "@zeke/shared";
import { makesStudioFile } from "@zeke/shared/studioBoardJobs";
import {
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { StudioBoardQuestion } from "../components/studio/studio-board-ask.tsx";
import type { StudioBoardSession } from "./studioBoardSession.ts";
import { useStudioStore } from "./studioStore.ts";
import type { StudioStoreActions } from "./studioStoreTypes.ts";
import type { StudioBoardRuns } from "./useStudioBoardRuns.ts";

/**
 * "Ask an agent" on the open whiteboard: when its box shows and where, what
 * it is about, and sending it. A question goes with the board as the person
 * sees it, so the board is saved first.
 */

const boxWidth = 420;
const boxHeight = 510;
const room = 12;
/** What the tools take at the bottom. */
const toolsHeight = 84;

const nothing: BoardSelected = { ids: [], counts: {} };
const notSaved = "The whiteboard could not be saved, so nothing was asked. Try again.";

/** Beside what is selected where there is room for it, else over the tools. */
const placeFor = (area: HTMLElement | null, board: BoardEditorHandle | null): CSSProperties => {
  const width = area?.clientWidth ?? 0;
  const height = area?.clientHeight ?? 0;
  const maxHeight = Math.max(200, height - toolsHeight - room);
  const selected = board?.selectedPlace() ?? null;
  const toTheRight = selected === null ? 0 : selected.right + 24;
  const toTheLeft = selected === null ? 0 : selected.left - 24 - boxWidth;
  const left =
    selected === null
      ? null
      : toTheRight + boxWidth + room <= width
        ? Math.max(room, toTheRight)
        : toTheLeft >= room
          ? toTheLeft
          : null;
  if (selected === null || left === null) {
    return { bottom: toolsHeight, left: "50%", transform: "translateX(-50%)", maxHeight };
  }
  const lowest = height - toolsHeight - Math.min(boxHeight, maxHeight);
  return { left, top: Math.max(room, Math.min(lowest, selected.top)), maxHeight };
};

export const useStudioBoardAsking = ({
  fileId,
  scope,
  board,
  runs,
  session,
  actions,
}: {
  readonly fileId: string;
  readonly scope: StudioScope | undefined;
  readonly board: RefObject<BoardEditorHandle | null>;
  readonly runs: StudioBoardRuns;
  readonly session: StudioBoardSession;
  readonly actions: Pick<
    StudioStoreActions,
    "askAboutBoard" | "openFilePreview" | "openLibraryFile"
  >;
}) => {
  const area = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const [selected, setSelected] = useState<BoardSelected>(nothing);
  const chatBeside = useStudioStore((s) => (s.activeView === "chats" ? s.selectedChatId : null));

  const close = useCallback(() => {
    setPlace(null);
    board.current?.focus();
  }, [board]);
  const isOpen = place !== null;
  const ask = useMemo<BoardAsk>(
    () => ({
      isOpen,
      onToggle: () => (isOpen ? close() : setPlace(placeFor(area.current, board.current))),
      onSelect: setSelected,
    }),
    [isOpen, close, board],
  );

  /** The run asked to make a file, while the person has left the board alone since. */
  const toOpen = useRef<string | null>(null);
  const send = async ({ words, job, target, chatId }: StudioBoardQuestion) => {
    if (scope === undefined || !(await session.save())) return notSaved;
    const answer = await actions.askAboutBoard(
      { board: { fileId, itemIds: selected.ids, job }, words, target, chatId },
      scope,
    );
    if (!answer.ok) return answer.message;
    close();
    toOpen.current = job !== null && makesStudioFile(job) ? answer.runId : null;
    return null;
  };

  const openMade = useCallback(
    (madeId: string, name: string) => {
      // A page is looked at in the browser; the pane shows only its code.
      if (/\.html?$/i.test(name)) void actions.openLibraryFile(madeId);
      else void actions.openFilePreview(madeId);
    },
    [actions],
  );
  const { ended, working, settle } = runs;
  useEffect(() => {
    const run = ended.find(({ runId }) => runId === toOpen.current);
    if (run?.isCompleted === false) {
      toOpen.current = null;
      return;
    }
    const [file] = run?.made ?? [];
    // A page the agent wrote is saved a moment after its run ended.
    if (run === undefined || file === undefined) return;
    toOpen.current = null;
    const isAlone = working.length === 0 && ended.length === 1;
    if (run.hasChanges || !isAlone || run.chatId !== chatBeside) return;
    settle(run.runId, "keep");
    openMade(file.fileId, file.name);
  }, [ended, working, chatBeside, settle, openMade]);

  return {
    area,
    ask,
    isOpen,
    place: place ?? {},
    selected,
    chatBeside,
    send,
    close,
    openMade,
    /** The board is in use again: what an agent makes no longer takes its place by itself. */
    onUsed: () => {
      toOpen.current = null;
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !isOpen) return;
      event.preventDefault();
      close();
    },
  };
};
