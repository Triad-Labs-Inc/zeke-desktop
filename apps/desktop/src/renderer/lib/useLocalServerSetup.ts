import type { LocalCommandRefusal } from "@zeke/shared/localServerCommandLine";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type {
  LocalServerDraft,
  LocalServerReviewed,
  LocalServerToReview,
  LocalValue,
} from "../../localServersIpc.ts";
import type { ConnectionEncoded, ConnectionsAnswer } from "../../connectionsIpc.ts";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import type { ConnectionsScope } from "./useConnections.ts";
import { refusalOfCommand, refusalWords } from "./localServerWords.ts";
import { useMounted } from "./useMounted.ts";

export type ReadyReview = Extract<LocalServerReviewed, { kind: "ready" }>;

/** What the review is for: a new tool in these projects, or another command for one there is. */
export type SetupTarget =
  | { readonly kind: "new"; readonly projectIds: ReadonlyArray<string> | null }
  | { readonly kind: "change"; readonly connectionId: string };

export interface LocalServerSetup {
  readonly draft: LocalServerDraft;
  readonly change: (part: Partial<LocalServerDraft>) => void;
  /** Of the draft's names, in their order; one that main has not looked for yet is left out. */
  readonly values: ReadonlyArray<LocalValue>;
  /** What the person typed, by name. It leaves the window with their yes, and nowhere else. */
  readonly typed: ReadonlyMap<string, string>;
  readonly type: (name: string, value: string | null) => void;
  readonly refusal: LocalCommandRefusal | null;
  readonly notice: string | null;
  /** Set once main read the files: the page to say yes on. */
  readonly review: ReadyReview | null;
  /** Main reads the draft as it was sent, so nobody may change it meanwhile. */
  readonly isChecking: boolean;
  /** Says at once what is wrong with the command as it is written. */
  readonly readCommand: () => void;
  /** The yes is on its way, which nothing takes back. Stays so once the connection is there. */
  readonly isTrusting: boolean;
  readonly check: (target: SetupTarget) => Promise<void>;
  /** The person's yes. Answers the connection, unless something changed or failed. */
  readonly trust: () => Promise<ConnectionEncoded | null>;
  readonly backToForm: () => void;
}

const wentWrong = "Something went wrong. Try again in a moment.";
const messageOf = (answer: ConnectionsAnswer<unknown>) =>
  "message" in answer ? answer.message : wentWrong;

/** Back at the form nothing has the focus: what had it went with the review. */
export function useFocusAfterReview(
  review: ReadyReview | null,
  title: RefObject<HTMLElement | null>,
) {
  const hadReview = useRef(false);
  useEffect(() => {
    // Unless the field that main refused has taken it.
    if (hadReview.current && review === null && document.activeElement === document.body) {
      title.current?.focus();
    }
    hadReview.current = review !== null;
  }, [review, title]);
}

/** A tool on this computer, from what the person types to their yes. */
export function useLocalServerSetup(
  { accountId, workspaceId }: ConnectionsScope,
  connectionId: string | null,
  first: LocalServerDraft,
): LocalServerSetup {
  const [draft, setDraft] = useState(first);
  const [found, setFound] = useState<ReadonlyMap<string, LocalValue>>(new Map());
  const [typed, setTyped] = useState<ReadonlyMap<string, string>>(new Map());
  const [refusal, setRefusal] = useState<LocalCommandRefusal | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [review, setReview] = useState<ReadyReview | null>(null);
  const [isChecking, setChecking] = useState(false);
  const [isTrusting, setTrusting] = useState(false);
  const mounted = useMounted();

  const { environmentNames } = draft;
  useEffect(() => {
    if (environmentNames.length === 0) {
      return undefined;
    }
    let isCurrent = true;
    void answerOf(
      window.zeke.findLocalValues(accountId, workspaceId, connectionId, environmentNames),
      noAnswer.notLoaded,
    ).then((answer) => {
      if (!isCurrent) {
        return;
      }
      if (answer.status === "done") {
        setFound(new Map(answer.value.map((value) => [value.name, value])));
      } else {
        setNotice(messageOf(answer));
      }
    });
    return () => {
      isCurrent = false;
    };
  }, [accountId, workspaceId, connectionId, environmentNames]);

  const change = useCallback((part: Partial<LocalServerDraft>) => {
    setDraft((current) => ({ ...current, ...part }));
    // It was about what stood in that field before.
    setRefusal((current) => {
      const at = current === null ? null : refusalWords(current).at;
      const isAbout =
        (at === "command" && part.commandLine !== undefined) ||
        (at === "folder" && part.folder !== undefined) ||
        (at === "values" && part.environmentNames !== undefined);
      return isAbout ? null : current;
    });
    setNotice(null);
  }, []);
  const type = useCallback(
    (name: string, value: string | null) =>
      setTyped((current) => {
        const next = new Map(current);
        if (value === null) {
          next.delete(name);
        } else {
          next.set(name, value);
        }
        return next;
      }),
    [],
  );
  const readCommand = useCallback(() => {
    const refused = draft.commandLine.trim() === "" ? null : refusalOfCommand(draft.commandLine);
    // Nothing wrong here takes back what main found: an edit does.
    if (refused !== null) {
      setRefusal(refused);
    }
  }, [draft.commandLine]);

  const show = useCallback((reviewed: LocalServerReviewed) => {
    setReview(reviewed.kind === "ready" ? reviewed : null);
    setRefusal(reviewed.kind === "refused" ? reviewed.refusal : null);
  }, []);
  /** What the page shows now, to ask for it again. */
  const shown = useRef<LocalServerToReview | null>(null);
  const turn = useRef(false);
  const check = async (target: SetupTarget) => {
    // A value written in the command stays in the window.
    const refused = refusalOfCommand(draft.commandLine);
    setRefusal(refused);
    setNotice(null);
    if (refused !== null || turn.current) {
      return;
    }
    turn.current = true;
    setChecking(true);
    const toReview: LocalServerToReview = { ...draft, name: draft.name.trim(), ...target };
    const answer = await answerOf(
      window.zeke.reviewLocalServer(accountId, workspaceId, toReview),
      noAnswer.notReviewed,
    );
    turn.current = false;
    if (!mounted.current) {
      return;
    }
    setChecking(false);
    if (answer.status === "done") {
      shown.current = toReview;
      show(answer.value);
    } else {
      setNotice(messageOf(answer));
    }
  };

  const sendYes = async ({
    reviewId,
    values: reviewed,
  }: ReadyReview): Promise<ConnectionEncoded | null> => {
    setNotice(null);
    const values = Object.fromEntries(
      [...typed].filter(
        ([name, value]) => value !== "" && reviewed.some((one) => one.name === name),
      ),
    );
    const answer = await answerOf(
      window.zeke.trustLocalServer(accountId, workspaceId, reviewId, values),
      noAnswer.notSaved,
    );
    if (!mounted.current) {
      return null;
    }
    if (answer.status !== "done") {
      // A yes counts once, so there has to be another look before the next one.
      const again =
        shown.current === null
          ? null
          : await answerOf(
              window.zeke.reviewLocalServer(accountId, workspaceId, shown.current),
              noAnswer.notReviewed,
            );
      if (!mounted.current) {
        return null;
      }
      if (again?.status === "done") {
        show(again.value);
      } else {
        setReview(null);
      }
      setNotice(messageOf(answer));
      return null;
    }
    if (answer.value.kind === "look_again") {
      show(answer.value.review);
      setNotice("Something changed while you were looking. This is how it is now.");
      return null;
    }
    return answer.value.connection;
  };
  const trust = async () => {
    if (review === null || turn.current) {
      return null;
    }
    turn.current = true;
    setTrusting(true);
    const connection = await sendYes(review);
    if (connection === null) {
      turn.current = false;
      setTrusting(false);
    }
    return connection;
  };

  return {
    draft,
    change,
    values: environmentNames.flatMap((name) => found.get(name) ?? []),
    typed,
    type,
    refusal,
    notice,
    review,
    isChecking,
    isTrusting,
    readCommand,
    check,
    trust,
    backToForm: () => {
      setReview(null);
      setNotice(null);
    },
  };
}
