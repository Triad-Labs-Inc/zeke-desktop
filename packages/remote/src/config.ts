import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { at } from "./unknown.ts";

/**
 * This computer's own choice to use remote machines. It lives outside the
 * repository, so a clone never turns them on for anyone.
 */
export type Config = {
  readonly on: boolean;
  /** Nothing new goes to a machine once the day's estimated cost reaches this. */
  readonly dailyDollars: number;
  readonly maxMachines: number;
  /** The Boat command: a name on the PATH, or a full path. */
  readonly boat: string;
};

export const defaults: Config = { on: false, dailyDollars: 2, maxMachines: 8, boat: "boat" };

export const remoteHome = (env: NodeJS.ProcessEnv): string =>
  env["ZEKE_REMOTE_HOME"] ?? path.join(homedir(), ".config", "zeke-remote");

const configPath = (home: string) => path.join(home, "config.json");

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

/** Throws when the file is there but not usable, so a typo never lifts the daily limit. */
export const readConfig = (home: string): Config => {
  let text: string;
  try {
    text = readFileSync(configPath(home), "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return defaults;
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  const setting = (name: keyof Config): unknown => at(parsed, name) ?? defaults[name];
  const [on, dailyDollars] = [setting("on"), setting("dailyDollars")];
  const [maxMachines, boat] = [setting("maxMachines"), setting("boat")];
  if (
    typeof on !== "boolean" ||
    typeof boat !== "string" ||
    typeof dailyDollars !== "number" ||
    dailyDollars < 0 ||
    typeof maxMachines !== "number" ||
    !Number.isInteger(maxMachines) ||
    maxMachines < 1
  ) {
    throw new Error("a setting has a wrong value");
  }
  return { on, dailyDollars, maxMachines, boat };
};

export const writeConfig = (home: string, config: Config): void => {
  mkdirSync(home, { recursive: true });
  writeFileSync(configPath(home), `${JSON.stringify(config, null, 2)}\n`);
};
