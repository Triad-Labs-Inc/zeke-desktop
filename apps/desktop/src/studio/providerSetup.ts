import type { StudioProvider } from "@zeke/shared/studioState";

/**
 * Providers Studio can install and sign in with one click. Everyone else
 * copies the vendor's command and runs it in Terminal.
 */
const guidedSetupProviders: ReadonlySet<StudioProvider> = new Set(["antigravity"]);

export const hasGuidedSetup = (provider: StudioProvider): boolean =>
  guidedSetupProviders.has(provider);

/**
 * Google's own installer, shown to the person before Studio runs it. It checks
 * the download's checksum, installs `~/.local/bin/agy`, and adds that folder to
 * the shell profile.
 */
export const antigravityInstallCommand =
  "curl -fsSL https://antigravity.google/cli/install.sh | bash";
