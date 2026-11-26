import type { HealthReportEncoded } from "@zeke/shared";

/** IPC channel names shared by the main process and the preload script. */
export const IpcChannel = {
  getHealthReport: "health-report:get",
} as const;

/** What the preload script exposes to the window as `window.zeke`. */
export interface ZekeApi {
  getHealthReport(): Promise<HealthReportEncoded>;
}
