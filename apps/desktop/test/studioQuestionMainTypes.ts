import type { StudioChangedEvent, StudioZekeApi } from "../src/studioIpc.ts";

/**
 * Main, for a test of the window. Apart from what makes it, since the window's
 * tests are type-checked without Node's types and Main without the page's.
 */
export interface StudioMainForTests {
  /** What the window calls. */
  readonly api: Pick<
    StudioZekeApi,
    "getStudioSnapshot" | "getStudioChatPage" | "answerStudioQuestion"
  >;
  /** Everything Main told the window so far, in order. */
  readonly changed: ReadonlyArray<StudioChangedEvent>;
  readonly makeChat: (title: string, parentChatId?: string) => Promise<string>;
  readonly show: (chatId: string) => Promise<void>;
  /** The person's message; answers with its run once the agent has it. */
  readonly say: (chatId: string, prompt: string) => Promise<string>;
  readonly stop: (runId: string) => Promise<void>;
  readonly runOnlyOneAtOnce: () => Promise<void>;
  /** Waits for a thread's run, by its place from 0. */
  readonly runOf: (chatId: string, place: number) => Promise<string>;
  /** Calls a Zeke tool as the agent whose turn started last. */
  readonly call: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** What the agent whose turn started last was given; waits for turn `count`. */
  readonly promptOfTurn: (count: number) => Promise<string>;
  /** Ends that agent's turn, and waits until Main has it. */
  readonly finish: (chatId: string) => Promise<void>;
  readonly setDiskFull: (isFull: boolean) => void;
  readonly close: () => Promise<void>;
}

export interface StudioMainForTestsModule {
  readonly openStudioMain: () => Promise<StudioMainForTests>;
}
