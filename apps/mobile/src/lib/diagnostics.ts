import type { AppConfig } from "./appConfig.ts";

/**
 * "About this app" in Account & Workspace: the version, which build this is, and
 * the server it talks to. Read only from the build's configuration, so it
 * can never show a session token or anything of an account.
 */

export interface DiagnosticsRow {
  readonly label: string;
  readonly value: string;
}

/** The server's host, with its port: an accepted origin has no path, so dropping the scheme leaves it. */
export const serverHostOf = (serverOrigin: string) =>
  serverOrigin.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");

export const diagnosticsRowsOf = (config: AppConfig): ReadonlyArray<DiagnosticsRow> => [
  { label: "Version", value: config.version ?? "Unknown" },
  { label: "Build", value: config.build === "development" ? "Development" : "Release" },
  { label: "Server", value: serverHostOf(config.serverOrigin) },
];
