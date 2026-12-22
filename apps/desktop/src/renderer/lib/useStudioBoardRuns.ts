import type { BoardPerson } from "@zeke/board-editor";
import type { StudioScope } from "@zeke/shared";
import { studioBoardRunWords } from "@zeke/shared/studioBoardRuns";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { StudioBoardRun, StudioZekeApi } from "../../studioIpc.ts";
import { docPresenceColorOf } from "@zeke/shared/docPresence";
import { studioProviderLabels } from "./studioModels.ts";
import { useStudioStore } from "./studioStore.ts";

/**
 * The agent runs that changed the open whiteboard: who is on it now, and
 * what each that ended did, until the person settles it. Asked again with
 * each version of the board and whenever a run begins or ends.
 */

export interface StudioEndedBoardRun {
  readonly runId: string;
  /** "Claude Code added 3 groups and moved 10 stickies." */
  readonly sentence: string;
}

export interface StudioBoardRuns {
  /** The agents at work, as the canvas shows others: a name and an outline. */
  readonly people: ReadonlyArray<BoardPerson>;
  readonly ended: ReadonlyArray<StudioEndedBoardRun>;
  /** The run being settled, if any. */
  readonly settling: string | null;
  /** What the last settling has left to say. */
  readonly notice: string | null;
  readonly dismissNotice: () => void;
  readonly settle: (runId: string, action: "keep" | "discard") => void;
}

/** Zeke's clay, for the agent at work; others beside it get colours of their own. */
const agentColor = "#C2603F";
/** The most that wait to be settled at once on screen; the rest follow. */
const mostShown = 3;

const notSettled = "That did not work, and nothing on the board changed. Try again.";

const keptWords = (kept: number) =>
  kept === 1
    ? "1 change stayed, because that item changed again since."
    : `${kept.toLocaleString("en")} changes stayed, because those items changed again since.`;

const personOf = ({ runId, provider, shownIds }: StudioBoardRun, index: number): BoardPerson => ({
  id: runId,
  name: `${studioProviderLabels[provider]} · editing`,
  color: index === 0 ? agentColor : docPresenceColorOf(runId).strong,
  cursor: { pointer: null, itemIds: shownIds, drag: null, stroke: null },
});

export const useStudioBoardRuns = ({
  fileId,
  versionId,
  scope,
  isOn,
  save,
  api = window.zeke,
}: {
  readonly fileId: string;
  readonly versionId: string | null;
  readonly scope: StudioScope | undefined;
  /** Whether the newest version is open: an older one has no one on it. */
  readonly isOn: boolean;
  /** Saves what this window has first, so taking back leaves it alone. */
  readonly save: () => Promise<boolean>;
  readonly api?: Pick<StudioZekeApi, "listStudioBoardRuns" | "settleStudioBoardRun">;
}): StudioBoardRuns => {
  const [runs, setRuns] = useState<ReadonlyArray<StudioBoardRun>>([]);
  const [settling, setSettling] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const activity = useStudioStore((s) =>
    s.activeRuns.map(({ runId, status }) => `${runId} ${status}`).join(),
  );
  const trigger = `${versionId ?? ""} ${activity} ${asked}`;
  useEffect(() => {
    if (!isOn || scope === undefined || trigger === "") return undefined;
    let isCurrent = true;
    api.listStudioBoardRuns({ fileId, expectedScope: scope }).then(
      (answer) => {
        if (isCurrent && answer.ok) setRuns(answer.data);
      },
      () => undefined,
    );
    return () => {
      isCurrent = false;
    };
  }, [api, fileId, scope, isOn, trigger]);

  // The longest at work first, so it keeps its colour when another joins.
  const people = useMemo(
    () =>
      runs
        .filter(({ isActive }) => isActive)
        .toReversed()
        .map(personOf),
    [runs],
  );
  const ended = useMemo(
    () =>
      runs
        .flatMap(({ runId, provider, isActive, summary }) => {
          const words = isActive ? "" : studioBoardRunWords(summary);
          return words === ""
            ? []
            : [{ runId, sentence: `${studioProviderLabels[provider]} ${words}.` }];
        })
        .slice(0, mostShown),
    [runs],
  );
  const settle = useCallback(
    (runId: string, action: "keep" | "discard") => {
      if (scope === undefined) return;
      setSettling(runId);
      setNotice(null);
      void (async () => {
        if (action === "discard" && !(await save())) return notSettled;
        const answer = await api.settleStudioBoardRun({
          fileId,
          runId,
          action,
          expectedScope: scope,
        });
        if (!answer.ok) return answer.message;
        return answer.data.kept === 0 ? null : keptWords(answer.data.kept);
      })()
        .catch(() => notSettled)
        .then((left) => {
          setNotice(left);
          setSettling(null);
          setAsked((count) => count + 1);
        });
    },
    [api, fileId, scope, save],
  );
  const dismissNotice = useCallback(() => setNotice(null), []);
  return { people, ended, settling, notice, dismissNotice, settle };
};
