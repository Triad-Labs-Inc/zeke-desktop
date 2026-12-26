import type { StudioProvider } from "@zeke/shared/studioState";

/**
 * Official non-interactive vendor curl installers Studio can run after an
 * explicit click. None requires Node or `sudo`; each installs into the user's
 * home directory and adds that folder to the shell profile.
 *
 * Main, Runner, and Renderer all read this single table so what the UI shows
 * and copies always matches what the runner executes.
 */
export const vendorInstallCommands = {
  "claude-code": "curl -fsSL https://claude.ai/install.sh | bash",
  codex: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
  antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  opencode: "curl -fsSL https://opencode.ai/v2/install | bash",
} as const;

export type GuidedInstallProvider = keyof typeof vendorInstallCommands;

/**
 * Pi's own npm command, for the person to copy: Studio doesn't run it, because it
 * needs their Node. `--ignore-scripts` is part of Pi's instructions.
 */
export const piInstallCommand = "npm install -g --ignore-scripts @earendil-works/pi-coding-agent";

/**
 * Pi used to be another npm package, and npm refuses to put the new one's `pi`
 * over the old one's. Removing one that isn't there does nothing.
 */
export const piUpdateCommand = `npm uninstall -g @mariozechner/pi-coding-agent && ${piInstallCommand}`;

export const antigravityInstallCommand = vendorInstallCommands.antigravity;

/** Providers Studio can install and update with one click (curl-installable CLIs). */
export const hasGuidedInstall = (provider: StudioProvider): provider is GuidedInstallProvider =>
  Object.hasOwn(vendorInstallCommands, provider);

/**
 * How a CLI its vendor's installer put in place updates itself. OpenCode is told the
 * version: left to choose, OpenCode 1 can pick a 2.x release, which it then refuses.
 */
export const selfUpdateArgs = (
  provider: GuidedInstallProvider,
  toVersion: string,
): ReadonlyArray<string> =>
  provider === "opencode" ? ["upgrade", toVersion, "--method", "curl"] : ["update"];

/** Providers Studio can also sign in to from the app (via the vendor's own protocol). */
const guidedSignInProviders: ReadonlySet<StudioProvider> = new Set([
  "antigravity",
  "claude-code",
  "codex",
]);

export const hasGuidedSignIn = (provider: StudioProvider): boolean =>
  guidedSignInProviders.has(provider);

/**
 * The only hosts Studio opens for a sign-in it was handed a link for. A provider
 * not listed opens the browser itself, so Studio has no link to open again.
 */
const signInHosts: Partial<Record<StudioProvider, ReadonlyArray<string>>> = {
  "claude-code": ["claude.ai", "claude.com"],
  codex: ["auth.openai.com"],
};

export const hasSignInLink = (provider: StudioProvider): boolean =>
  signInHosts[provider] !== undefined;

/** The vendor's own sign-in page, or `null` for anything else. */
export const validateSignInUrl = (provider: StudioProvider, rawUrl: string): string | null => {
  const url = URL.parse(rawUrl);
  return url !== null &&
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    signInHosts[provider]?.includes(url.hostname) === true
    ? url.toString()
    : null;
};

/** Providers whose sign-in can end in a code to paste, for a browser that can't come back. */
export const hasSignInCode = (provider: StudioProvider): boolean => provider === "claude-code";

/** Providers Studio can sign out of the CLI itself, after asking. */
const guidedSignOutProviders: ReadonlySet<StudioProvider> = new Set(["claude-code", "codex"]);

export const hasGuidedSignOut = (provider: StudioProvider): boolean =>
  guidedSignOutProviders.has(provider);

export const hasGuidedSetupStep = (
  provider: StudioProvider,
  step: "install" | "update" | "sign_in" | "sign_out",
): boolean => {
  switch (step) {
    case "install":
    case "update":
      return hasGuidedInstall(provider);
    case "sign_in":
      return hasGuidedSignIn(provider);
    case "sign_out":
      return hasGuidedSignOut(provider);
  }
  return step satisfies never;
};
