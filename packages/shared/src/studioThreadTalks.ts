import type { StudioThreadMessage } from "./DesktopStudio.ts";
import {
  permissionModeRank,
  type StudioChatAccess,
  type StudioPermissionMode,
} from "./studioState.ts";

/**
 * Agents writing to each other's threads (`zeke_send_message`): the limits, and
 * what a message says beside its words. Effect-free, for the window and main.
 */

export const studioTalkLimits = {
  /** One message, in characters. */
  messageLength: 8_000,
  /** What the sender quotes of the person. */
  askedForLength: 500,
  /** The fewest words of a quote that stands alone; "yes" could agree to anything. */
  quotedWords: 3,
  /** Sent by one run, to any thread. */
  perRun: 10,
  /** Waiting for one thread's next run, which reads as many at once. */
  waiting: 20,
  /** Held between two paused threads. */
  paused: 5,
  /** Runs from which one of two separate threads may write to the other without the person. */
  rounds: 10,
  /** The same for two threads of one tree. */
  roundsInTree: 30,
  /** Runs that other threads may start in one tree without the person, whatever starts them. */
  runsInTree: 200,
  /** Runs that separate threads may start among themselves without the person. */
  runsInGroup: 40,
} as const;

/** What a thread may do at most: its run's permission mode, or only read. */
export type StudioThreadReach = StudioPermissionMode | "read_only";

export const studioThreadReach = (
  access: StudioChatAccess,
  mode: StudioPermissionMode,
): StudioThreadReach => (access === "read_only" ? access : mode);

const rankOf = (reach: StudioThreadReach): number =>
  reach === "read_only" ? -1 : permissionModeRank[reach];

/** Whether a thread may be told something by one with `sender`: never by one that may do less. */
export const mayStudioThreadReach = (
  sender: StudioThreadReach,
  receiver: StudioThreadReach,
): boolean => rankOf(receiver) <= rankOf(sender);

/** What the person said that a message was sent for. Main found it among their own words. */
export interface StudioSentPayload {
  readonly askedFor: string;
  /** When they said it: only words from after a Stop take that back. */
  readonly saidAt?: string;
  /** The question it answered, which an agent wrote; missing for what they typed. */
  readonly question?: string;
}

const textIn = (payload: unknown, key: keyof StudioSentPayload): string | undefined => {
  const text: unknown =
    typeof payload === "object" && payload !== null && Object.hasOwn(payload, key)
      ? Reflect.get(payload, key)
      : undefined;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
};

export const readStudioAskedFor = ({
  payload,
}: Pick<StudioThreadMessage, "payload">): StudioSentPayload | null => {
  const askedFor = textIn(payload, "askedFor");
  const saidAt = textIn(payload, "saidAt");
  const question = textIn(payload, "question");
  return askedFor === undefined
    ? null
    : {
        askedFor,
        ...(saidAt === undefined ? {} : { saidAt }),
        ...(question === undefined ? {} : { question }),
      };
};

/** Threads that went on for long enough, and wait for the person to say whether to keep going. */
export interface StudioPausedTalk {
  /** Two threads, a whole tree, or separate threads that write to each other. */
  readonly kind: "pair" | "tree" | "group";
  /**
   * The threads that ask: both, every one of the group, or the one at the top of
   * the tree, and once that is settled the open ones in it. After those of a tree
   * come the threads whose messages to it wait, for they wait with them.
   */
  readonly threads: ReadonlyArray<StudioTalkThread>;
  /** How many messages are saved and not delivered. */
  readonly waiting: number;
}

export interface StudioTalkThread {
  readonly chatId: string;
  readonly title: string;
}

export type StudioTalkDecision = "keep_going" | "stop";
