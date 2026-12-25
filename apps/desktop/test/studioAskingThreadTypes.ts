import type { GeneratedUiAnswers } from "@zeke/shared/generatedUi";
import type { TempLibrary } from "./studioTempLibraryTypes.ts";

/** What `studioAskingThread.ts` offers; apart from it for the reason `studioTempLibraryTypes.ts` gives. */
export interface AskingThread {
  /** The thread's run writes these files in its folder, asks, and ends. Answers what was saved. */
  readonly ask: (
    files: Readonly<Record<string, Uint8Array>>,
    layout: unknown,
  ) => Promise<{ readonly questionId: string; readonly saved: unknown }>;
  /** The window's own calls, through main's handlers. */
  readonly read: TempLibrary["read"];
  readonly answer: (questionId: string, answers: GeneratedUiAnswers) => Promise<boolean>;
  /** What the agent is given in the run its answer started. */
  readonly nextPrompt: () => Promise<string>;
  readonly close: () => Promise<void>;
}

export interface AskingThreadModule {
  readonly openAskingThread: () => Promise<AskingThread>;
}
