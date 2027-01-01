import type { DesktopBuild } from "@zeke/shared";
import { connectionDirectory, readyApps } from "../../connectionDirectory.ts";
import type { Directory } from "./connectionCatalog.ts";

/**
 * The environment variable that, as `1`, lets a development run connect the
 * listed apps nobody has tried with Zeke yet, so that somebody can.
 */
export const uncheckedAppsSetting = "ZEKE_TRY_UNCHECKED_APPS";

/** The listed apps this run offers. An installed build only has the ready ones, whatever is set. */
export const offeredApps = (
  build: DesktopBuild,
  env: Readonly<Record<string, string | undefined>>,
): Directory =>
  build === "development" && env[uncheckedAppsSetting] === "1"
    ? connectionDirectory.filter(({ state }) => state.kind !== "unsupported")
    : readyApps;
