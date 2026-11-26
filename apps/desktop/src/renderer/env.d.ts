import type { ZekeApi } from "../ipc.ts";

declare global {
  interface Window {
    zeke: ZekeApi;
  }
}
