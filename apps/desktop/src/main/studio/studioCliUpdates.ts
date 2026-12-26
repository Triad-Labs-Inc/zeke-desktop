import type { CliUpdateOffer, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { realpath } from "node:fs/promises";
import semver from "semver";
import type { StudioCliUpdate } from "../../studioIpc.ts";
import { piInstallCommand, piUpdateCommand } from "../../studio/providerSetup.ts";

/**
 * Whether a newer version of an agent CLI is out, and who can put it in place.
 *
 * Looked up only when the person asks. Each version comes from where that very
 * install gets its updates, because Homebrew and npm can be behind the vendor.
 * Requests carry nothing about the person or this Mac. A CLI updates itself only
 * when its own installer put it there: running it over a package manager's copy
 * would leave two. Everyone else gets the package manager's command to copy, and
 * an install nobody here recognises gets none.
 */

const lookupTimeoutMillis = 8_000;

export type FetchText = (url: string) => Promise<string>;

export const fetchTextFromWeb: FetchText = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(lookupTimeoutMillis) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.text();
};

interface CliInstall {
  /** Where its next version is announced, and how to read it there. */
  readonly source: { readonly url: string; readonly read: (text: string) => unknown };
  /** Copied for the person to run; `null` when the CLI updates itself. */
  readonly command: string | null;
}

const field = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null
        ? Object.getOwnPropertyDescriptor(current, key)?.value
        : undefined,
    value,
  );
const readField =
  (...keys: ReadonlyArray<string>) =>
  (text: string): unknown =>
    field(JSON.parse(text), ...keys);

const npmSource = (name: string): CliInstall["source"] => ({
  url: `https://registry.npmjs.org/${name}/latest`,
  read: readField("version"),
});

const claudeSource: CliInstall["source"] = {
  url: "https://downloads.claude.ai/claude-code-releases/latest",
  read: (text) => text,
};
const codexSource: CliInstall["source"] = {
  url: "https://releases.openai.com/codex/channels/latest",
  read: readField("tag_name"),
};
const antigravitySource = (): CliInstall["source"] => ({
  // The address Google's own installer reads (`antigravity.google/cli/install.sh`).
  url: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_${process.arch === "x64" ? "amd64" : "arm64"}.json`,
  read: readField("version"),
});

/** OpenCode 2 changes the saved chats of OpenCode 1, so an update never crosses from one to the other. */
const openCodePackage = (version: string): string =>
  version.startsWith("1.") ? "opencode-ai" : "@opencode/cli";

const oldPiPackage = "@mariozechner/pi-coding-agent";
const piPackage = "@earendil-works/pi-coding-agent";

const npmPackages: Readonly<Record<StudioProvider, ReadonlyArray<string>>> = {
  "claude-code": ["@anthropic-ai/claude-code"],
  codex: ["@openai/codex"],
  antigravity: [],
  opencode: ["@opencode/cli", "opencode-ai"],
  pi: [piPackage, oldPiPackage],
};

const casks: Partial<Record<StudioProvider, string>> = {
  "claude-code": "claude-code",
  codex: "codex",
};
const formulas: Partial<Record<StudioProvider, string>> = {
  opencode: "opencode",
  pi: "pi-coding-agent",
};

const selfInstalled = (
  provider: StudioProvider,
  path: string,
  version: string,
): CliInstall["source"] | null => {
  switch (provider) {
    case "claude-code":
      return path.includes("/.local/share/claude/") ? claudeSource : null;
    case "codex":
      return path.includes("/packages/standalone/") ? codexSource : null;
    case "antigravity":
      return /\/(?:\.local|\.antigravity)\/bin\/agy$/.test(path) ? antigravitySource() : null;
    case "opencode":
      return path.endsWith("/.opencode/bin/opencode") ? npmSource(openCodePackage(version)) : null;
    case "pi":
      return null;
  }
  return provider satisfies never;
};

const packageManagerCommand = (provider: StudioProvider, name: string, path: string) => {
  const manager = path.includes("/.bun/install/global/")
    ? "bun"
    : /\/pnpm\/|\/\.pnpm\//.test(path)
      ? "pnpm"
      : null;
  if (manager !== null) {
    return name === oldPiPackage
      ? `${manager} remove -g ${oldPiPackage} && ${manager} add -g ${piPackage}@latest`
      : `${manager} add -g ${name}@latest`;
  }
  // Volta and mise keep npm packages in folders that npm itself doesn't update.
  if (/\/\.volta\/|\/mise\/installs\/npm-/.test(path) || !path.includes("/lib/node_modules/")) {
    return null;
  }
  if (provider === "pi") {
    return name === piPackage ? piInstallCommand : piUpdateCommand;
  }
  return `npm install -g ${name}@latest`;
};

/** Who put the CLI at this real path, or `null` for an install Studio doesn't recognise. */
export const recognizeCliInstall = (
  provider: StudioProvider,
  path: string,
  version: string,
): CliInstall | null => {
  const source = selfInstalled(provider, path, version);
  if (source !== null) {
    return { source, command: null };
  }
  const cask = casks[provider];
  if (cask !== undefined && path.includes(`/Caskroom/${cask}/`)) {
    return {
      source: {
        url: `https://formulae.brew.sh/api/cask/${cask}.json`,
        read: readField("version"),
      },
      command: `brew upgrade --cask ${cask}`,
    };
  }
  const formula = formulas[provider];
  if (formula !== undefined && path.includes(`/Cellar/${formula}/`)) {
    return provider === "opencode" && version.startsWith("1.")
      ? null
      : {
          source: {
            url: `https://formulae.brew.sh/api/formula/${formula}.json`,
            read: readField("versions", "stable"),
          },
          command: `brew upgrade ${formula}`,
        };
  }
  const name = npmPackages[provider].find((entry) => path.includes(`/node_modules/${entry}/`));
  if (name === undefined) {
    return null;
  }
  const command = packageManagerCommand(provider, name, path);
  // Pi moved to a new package; the old one gets no more versions.
  const current = provider === "pi" ? piPackage : name;
  return command === null ? null : { source: npmSource(current), command };
};

export interface CheckedCliUpdate {
  readonly update: StudioCliUpdate;
  /** The command `copy_update` copies. It stays in Main. */
  readonly command: string | null;
  /** The install that was checked, which the offer is for; `null` without an offer. */
  readonly offer: CliUpdateOffer | null;
}

/** Whether the CLI found at `binaryPath` is still the install an offer was made for. */
export const isSameInstall = (
  offer: CliUpdateOffer,
  installed: { readonly binaryPath: string | null; readonly version: string | null },
): Effect.Effect<boolean> => {
  const { binaryPath, version } = installed;
  return binaryPath === null || version !== offer.fromVersion
    ? Effect.succeed(false)
    : Effect.tryPromise(() => realpath(binaryPath)).pipe(
        Effect.map((path) => path === offer.realBinaryPath),
        Effect.orElseSucceed(() => false),
      );
};

/** Looks up the newest version for one installed CLI. Never fails: not knowing is an answer. */
export const checkCliUpdate = (
  provider: StudioProvider,
  installed: { readonly binaryPath: string | null; readonly version: string | null },
  fetchText: FetchText,
): Effect.Effect<CheckedCliUpdate> => {
  const { binaryPath, version } = installed;
  const unknown: CheckedCliUpdate = {
    update: { checkedVersion: version, latestVersion: null, action: null },
    command: null,
    offer: null,
  };
  const current = semver.valid(version);
  if (binaryPath === null || current === null) {
    return Effect.succeed(unknown);
  }
  return Effect.tryPromise(async (): Promise<CheckedCliUpdate> => {
    const realBinaryPath = await realpath(binaryPath);
    const install = recognizeCliInstall(provider, realBinaryPath, current);
    if (install === null) {
      return unknown;
    }
    const announced = install.source.read(await fetchText(install.source.url));
    const latestVersion =
      typeof announced === "string" ? semver.valid(announced.trim().replace(/^rust-v/, "")) : null;
    if (latestVersion === null) {
      return unknown;
    }
    const newer = semver.gt(latestVersion, current);
    return {
      update: {
        checkedVersion: version,
        latestVersion,
        action: !newer ? null : install.command === null ? "update" : "copy",
      },
      command: newer ? install.command : null,
      offer: newer ? { realBinaryPath, fromVersion: current, toVersion: latestVersion } : null,
    };
  }).pipe(Effect.orElseSucceed(() => unknown));
};
