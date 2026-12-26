import type { BoardPerson } from "@zeke/board-editor";
import type { StudioProvider, StudioScope } from "@zeke/shared";
import { docPresenceColors } from "@zeke/shared/docPresence";
import { studioBoardJobWords } from "@zeke/shared/studioBoardJobs";
import { studioBoardRunWords } from "@zeke/shared/studioBoardRuns";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StudioBoardRun, StudioZekeApi } from "../../studioIpc.ts";
import { studioProviderLabels } from "./studioModels.ts";
import { useStudioStore } from "./studioStore.ts";

/**
 * The agent runs at work on the open whiteboard or asked about it, and what
 * each that ended did, until the person settles it. Asked again with each
 * version of the board, whenever a run begins or ends, and as a file comes
 * from one of their chats: what a run wrote is saved only after it ended.
 */

/** How an agent shows on the board, the same from its first moment there to Keep or Discard. */
export interface StudioBoardAgent {
  readonly runId: string;
  readonly chatId: string;
  readonly provider: StudioProvider;
  /** "Claude Code", and "Claude Code 2" beside it. */
  readonly name: string;
  readonly color: string;
  /** What it was asked on the board; `null` for an ordinary message. */
  readonly task: string | null;
}

export interface StudioWorkingBoardRun extends StudioBoardAgent {
  readonly isWaiting: boolean;
  readonly needsPermission: boolean;
}

export interface StudioEndedBoardRun extends StudioBoardAgent {
  /** "Claude Code added 3 groups and moved 10 stickies." */
  readonly sentence: string;
  /** Whether anything it changed on the board is left to keep or take back. */
  readonly hasChanges: boolean;
  /** Not failed, stopped or interrupted: then what it made may be only a part. */
  readonly isCompleted: boolean;
  readonly made: StudioBoardRun["made"];
}

export interface StudioBoardRuns {
  /** The agents at work, as the canvas shows others: a name and an outline. */
  readonly people: ReadonlyArray<BoardPerson>;
  /** The longest at work first; those that wait for their turn too. */
  readonly working: ReadonlyArray<StudioWorkingBoardRun>;
  readonly ended: ReadonlyArray<StudioEndedBoardRun>;
  readonly isSettling: boolean;
  /** What the last settling or stopping has left to say. */
  readonly notice: string | null;
  readonly dismissNotice: () => void;
  readonly settle: (runId: string, action: "keep" | "discard") => void;
  readonly keepAll: () => void;
  /** Stops every run at work on this board, and no other. */
  readonly stopAll: () => void;
}

/** Teal for the first agent, apart from your own steel selection; others get the colours people have. */
const agentColors: ReadonlyArray<string> = [
  "#2C7078",
  // Without the teal nearly the same, and the clay, which is for whoever waits for the person.
  ...docPresenceColors
    .map(({ strong }) => strong)
    .filter((color) => color !== "#2F8A8A" && color !== "#B8613F"),
];

const notSettled = "That did not work, and nothing on the board changed. Try again.";
const notStopped = "Not every agent could be stopped. Try again.";

const keptWords = (kept: number) =>
  kept === 1
    ? "1 change stayed, because that item changed again since."
    : `${kept.toLocaleString("en")} changes stayed, because those items changed again since.`;

interface Mark {
  readonly color: string;
  readonly number: number;
}
type Marks = ReadonlyMap<string, Mark>;

/** Each run's colour and number: kept while it is listed, and never those of another there. */
const marksFor = (runs: ReadonlyArray<StudioBoardRun>, before: Marks): Marks => {
  const marks = new Map<string, Mark>();
  for (const { runId } of runs) {
    const mark = before.get(runId);
    if (mark !== undefined) marks.set(runId, mark);
  }
  const providerOf = new Map(runs.map(({ runId, provider }) => [runId, provider]));
  // Listed newest first, and the first to come is the first to be named.
  for (const { runId, provider } of runs.toReversed()) {
    if (marks.has(runId)) continue;
    const colors = new Set([...marks.values()].map(({ color }) => color));
    const numbers = new Set(
      [...marks].flatMap(([id, mark]) => (providerOf.get(id) === provider ? [mark.number] : [])),
    );
    let number = 1;
    while (numbers.has(number)) number += 1;
    const color =
      agentColors.find((each) => !colors.has(each)) ??
      agentColors[marks.size % agentColors.length]!;
    marks.set(runId, { color, number });
  }
  return marks;
};

const agentOf = (
  { runId, chatId, provider, asked }: StudioBoardRun,
  mark: Mark | undefined,
): StudioBoardAgent => ({
  runId,
  chatId,
  provider,
  name: `${studioProviderLabels[provider]}${mark === undefined || mark.number === 1 ? "" : ` ${mark.number}`}`,
  color: mark?.color ?? agentColors[0]!,
  task:
    asked === null
      ? null
      : asked.job === null
        ? asked.words.replaceAll(/\s+/g, " ").trim()
        : studioBoardJobWords[asked.job],
});

/** How a run that ended says so on the board; `null` when there is nothing of it to say there. */
const endingOf = (run: StudioBoardRun, name: string): string | null => {
  const { status, summary, asked, problem, made } = run;
  const words = studioBoardRunWords(summary);
  if (asked === null && words === "") return null;
  const refused = run.wasRefused ? " You did not allow something it asked for." : "";
  const files = made.map(({ name: fileName }) => `“${studioDisplayTitle(fileName)}”`).join(", ");
  if (status === "completed") {
    if (words !== "") {
      return `${name} ${words}${files === "" ? "" : `, and made ${files}`}.${refused}`;
    }
    if (files !== "") return `${name} made ${files}.${refused}`;
    return `${name} finished and changed nothing on the board. Its answer is in the thread.${refused}`;
  }
  const partly = files === "" ? "" : ` What it made is unfinished: ${files}.`;
  const before = `${words === "" ? " Nothing on the board changed." : ` Before that it ${words}.`}${partly}`;
  if (status === "cancelled") return `${name} was stopped.${before}${refused}`;
  if (status === "interrupted") return `${name} was interrupted.${before}${refused}`;
  const why = problem?.trim() ?? "";
  return `${name} could not finish.${why === "" ? "" : ` ${why.replace(/[.\s]*$/, ".")}`}${before}${refused}`;
};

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
  readonly api?: Pick<
    StudioZekeApi,
    "listStudioBoardRuns" | "settleStudioBoardRun" | "stopStudioBoardRuns"
  >;
}): StudioBoardRuns => {
  const [{ runs, marks }, setListed] = useState<{
    readonly runs: ReadonlyArray<StudioBoardRun>;
    readonly marks: Marks;
  }>({ runs: [], marks: new Map() });
  const [isSettling, setIsSettling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const activity = useStudioStore((s) =>
    s.activeRuns.map(({ runId, status }) => `${runId} ${status}`).join(),
  );
  const files = useStudioStore((s) => {
    const chats = new Set<string | null>(runs.map(({ chatId }) => chatId));
    return s.libraryFiles
      .filter(({ sourceChatId }) => chats.has(sourceChatId))
      .map((file) => file.fileId)
      .toSorted()
      .join();
  });
  const trigger = `${versionId ?? ""} ${activity} ${files} ${asked}`;
  useEffect(() => {
    if (!isOn || scope === undefined || trigger === "") return undefined;
    let isCurrent = true;
    api.listStudioBoardRuns({ fileId, expectedScope: scope }).then(
      (answer) => {
        if (!isCurrent || !answer.ok) return;
        const { data } = answer;
        setListed((before) => ({ runs: data, marks: marksFor(data, before.marks) }));
      },
      () => undefined,
    );
    return () => {
      isCurrent = false;
    };
  }, [api, fileId, scope, isOn, trigger]);

  const { working, people } = useMemo(() => {
    const active = runs.filter(({ isActive }) => isActive).toReversed();
    return {
      working: active.map((run) => ({
        ...agentOf(run, marks.get(run.runId)),
        isWaiting: run.status === "queued",
        needsPermission: run.status === "waiting_approval",
      })),
      people: active.flatMap((run): ReadonlyArray<BoardPerson> => {
        if (run.status === "queued") return [];
        const { runId, name, color } = agentOf(run, marks.get(run.runId));
        const cursor = { pointer: null, itemIds: run.shownIds, drag: null, stroke: null };
        return [{ id: runId, name: `${name} · editing`, color, cursor }];
      }),
    };
  }, [runs, marks]);
  const ended = useMemo(
    () =>
      runs.flatMap((run): ReadonlyArray<StudioEndedBoardRun> => {
        if (run.isActive) return [];
        const agent = agentOf(run, marks.get(run.runId));
        const sentence = endingOf(run, agent.name);
        const hasChanges = studioBoardRunWords(run.summary) !== "";
        const isCompleted = run.status === "completed";
        return sentence === null
          ? []
          : [{ ...agent, sentence, hasChanges, isCompleted, made: run.made }];
      }),
    [runs, marks],
  );

  /** Does `work`, says what it has left to say, and asks how the runs are now. */
  const isBusy = useRef(false);
  const during = useCallback((work: () => Promise<string | null>, failed: string) => {
    // A second click comes before the buttons show that the first one counts.
    if (isBusy.current) return;
    isBusy.current = true;
    setIsSettling(true);
    setNotice(null);
    void work()
      .catch(() => failed)
      .then((left) => {
        isBusy.current = false;
        setNotice(left);
        setIsSettling(false);
        setAsked((count) => count + 1);
      });
  }, []);
  const settle = useCallback(
    (runId: string, action: "keep" | "discard") => {
      if (scope === undefined) return;
      during(async () => {
        if (action === "discard" && !(await save())) return notSettled;
        const request = { fileId, runId, action, expectedScope: scope };
        const answer = await api.settleStudioBoardRun(request);
        if (!answer.ok) return answer.message;
        return answer.data.kept === 0 ? null : keptWords(answer.data.kept);
      }, notSettled);
    },
    [api, fileId, scope, save, during],
  );
  const keepAll = useCallback(() => {
    if (scope === undefined) return;
    during(async () => {
      let left: string | null = null;
      for (const { runId } of ended) {
        const request = { fileId, runId, action: "keep", expectedScope: scope } as const;
        const answer = await api.settleStudioBoardRun(request);
        if (!answer.ok) left = answer.message;
      }
      return left;
    }, notSettled);
  }, [api, fileId, scope, ended, during]);
  const stopAll = useCallback(() => {
    if (scope === undefined) return;
    during(async () => {
      const answer = await api.stopStudioBoardRuns({ fileId, expectedScope: scope });
      if (!answer.ok) return answer.message;
      return answer.data.left === 0 ? null : notStopped;
    }, notStopped);
  }, [api, fileId, scope, during]);
  const dismissNotice = useCallback(() => setNotice(null), []);
  return {
    people,
    working,
    ended,
    isSettling,
    notice,
    dismissNotice,
    settle,
    keepAll,
    stopAll,
  };
};
