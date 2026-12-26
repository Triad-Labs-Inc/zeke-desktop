import type { StudioScope } from "@zeke/shared";
import type { StudioAnswer } from "./studioIpc.ts";

/**
 * Effect-free IPC contracts for the quiet line at the bottom of Studio's
 * sidebar that says this Mac is seriously low on memory or disk. The main
 * process measures (`main/studio/StudioMachineLoad.ts`); the window only
 * draws it. None of it is ever sent off the computer, analytics included.
 */

export const StudioMachineLoadIpcChannel = {
  getStudioMachineWarning: "studio:get-machine-warning",
  dismissStudioMachineWarning: "studio:dismiss-machine-warning",
  getStudioMachineUse: "studio:get-machine-use",
  /** Main to window: the warning appeared, changed or went away. */
  studioMachineWarningChanged: "studio:machine-warning-changed",
} as const;

export const studioMachineLoadChannels = [
  StudioMachineLoadIpcChannel.getStudioMachineWarning,
  StudioMachineLoadIpcChannel.dismissStudioMachineWarning,
  StudioMachineLoadIpcChannel.getStudioMachineUse,
] as const;

export type StudioMachineLoadChannel = (typeof studioMachineLoadChannels)[number];

/** What the line says now. It names no thread, account or workspace. */
export interface StudioMachineWarning {
  readonly memoryLow: boolean;
  /** Free bytes on the disk that holds the worktrees; `null` while there is enough. */
  readonly diskFreeBytes: number | null;
  /** Goes up each time a warning appears or comes back, so each is read out once. */
  readonly appearance: number;
}

/** A running thread's memory, or the size of a thread's worktree. */
export interface StudioThreadUse {
  readonly chatId: string;
  readonly title: string;
  /** `null` when it could not be measured. */
  readonly bytes: number | null;
  /** The memory is of an agent program that serves other threads too, not of this one alone. */
  readonly shared: boolean;
}

export interface StudioMachineUseRequest {
  readonly resource: "memory" | "disk";
  /** The workspace on screen: refused unless it is still the active one. */
  readonly expectedScope: StudioScope;
}

export interface StudioMachineLoadZekeApi {
  /** `null` while nothing needs saying. */
  readonly getStudioMachineWarning: () => Promise<StudioMachineWarning | null>;
  /** Hides the warning the person saw until it gets worse, or clears and happens again. */
  readonly dismissStudioMachineWarning: (appearance: number) => Promise<void>;
  /** The workspace's threads, the one that takes the most first. */
  readonly getStudioMachineUse: (
    request: StudioMachineUseRequest,
  ) => Promise<StudioAnswer<ReadonlyArray<StudioThreadUse>>>;
  readonly onStudioMachineWarningChanged: (
    listener: (warning: StudioMachineWarning | null) => void,
  ) => () => void;
}
