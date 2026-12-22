import { hashAccountFingerprint, isRecord, studioClientVersion } from "./adapterUtils.ts";
import type { ProviderCliAuthStatus } from "./cliDiscovery.ts";
import type { JsonRpcTransport } from "./jsonRpcTransport.ts";
import {
  type CodexModelCatalog,
  type ProbeTracker,
  type ProviderModelDiscoveryInput,
  readCodexModelCatalog,
  runJsonRpcProbe,
} from "./modelDiscovery.ts";

/**
 * Codex sign-in status, asked of `codex app-server` itself (`account/read`).
 * Codex's saved login file is its own: Studio never opens it.
 */

/** A signed-in account can take over a second to answer; this leaves room for a slow network. */
export const codexAccountProbeTimeoutMillis = 10_000;

const signedOut: ProviderCliAuthStatus = {
  signedIn: false,
  detail: "Sign in with `codex login`.",
};

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

/** Maps an `account/read` result to a sign-in status that names nobody. */
export const parseCodexAccount = (result: unknown): ProviderCliAuthStatus => {
  if (!isRecord(result)) {
    return signedOut;
  }
  const accountType = isRecord(result.account) ? nonEmptyString(result.account.type) : null;
  if (!isRecord(result.account) || accountType === null) {
    // No OpenAI account, and none needed: the user's Codex config names its own provider.
    return result.requiresOpenaiAuth === false
      ? {
          signedIn: true,
          detail: "Codex is using the model provider in its own config.",
          accountFingerprint: hashAccountFingerprint("codex", "type=custom"),
        }
      : signedOut;
  }
  if (accountType !== "chatgpt") {
    // Codex does not say which key or cloud account this is, so swapping one key
    // for another reads as the same account.
    return {
      signedIn: true,
      detail:
        accountType === "apiKey"
          ? "Codex is using an API key."
          : "Codex is using a cloud provider account.",
      accountFingerprint: hashAccountFingerprint("codex", `type=${accountType}`),
    };
  }
  const identity =
    nonEmptyString(result.account.email)?.toLowerCase() ??
    nonEmptyString(result.account.userId) ??
    nonEmptyString(result.account.accountId) ??
    nonEmptyString(result.userId);
  // The plan tells a personal workspace from a team one under the same email.
  const plan = nonEmptyString(result.account.planType) ?? "";
  return {
    signedIn: true,
    detail: "Signed in to Codex.",
    accountFingerprint:
      identity !== null
        ? hashAccountFingerprint("codex", `type=chatgpt\0identity=${identity}\0plan=${plan}`)
        : null,
  };
};

/** Codex failed or never replied, so nothing says it is signed in. */
export const codexDidNotAnswer: ProviderCliAuthStatus = {
  signedIn: false,
  detail: "Codex did not answer. Check again, or sign in with `codex login`.",
};

/**
 * Asks an initialized `codex app-server` session who is signed in. Trust only a
 * session that just started: a running one answers from memory, so it still
 * reports an account that has since signed out.
 */
export const readCodexAccount = async (
  transport: JsonRpcTransport,
  timeoutMillis: number,
): Promise<ProviderCliAuthStatus> =>
  parseCodexAccount(
    await transport.request("account/read", { refreshToken: false }, timeoutMillis),
  );

export interface CodexAccountProbe extends ProviderCliAuthStatus {
  /** `null` when signed out, not asked for, or not answered. */
  readonly catalog: CodexModelCatalog | null;
}

/**
 * Reads the account from a fresh `codex app-server`, then the models from that
 * same process when `modelTimeoutMillis` is set and someone is signed in.
 */
export const probeCodexAccount = async (
  input: ProviderModelDiscoveryInput & { readonly modelTimeoutMillis?: number },
  tracker?: ProbeTracker,
): Promise<CodexAccountProbe> => {
  const { modelTimeoutMillis } = input;
  const accountDeadline = Date.now() + input.timeoutMillis;
  const accountMillis = (): number => Math.max(1, accountDeadline - Date.now());
  const probe = await runJsonRpcProbe<CodexAccountProbe>({
    binaryPath: input.binaryPath,
    args: ["app-server", "--stdio"],
    env: input.env,
    timeoutMillis: input.timeoutMillis + (modelTimeoutMillis ?? 0),
    ...(tracker !== undefined ? { tracker } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    run: async (transport) => {
      await transport.request(
        "initialize",
        {
          clientInfo: { name: "zeke-desktop", version: studioClientVersion },
          capabilities: null,
        },
        accountMillis(),
      );
      transport.notify("initialized", {});
      const status = await readCodexAccount(transport, accountMillis());
      if (!status.signedIn || modelTimeoutMillis === undefined) {
        return { ...status, catalog: null };
      }
      const modelDeadline = Date.now() + modelTimeoutMillis;
      const catalog = await readCodexModelCatalog(transport, () =>
        Math.max(1, modelDeadline - Date.now()),
      ).catch(() => null);
      return { ...status, catalog };
    },
  });
  return probe ?? { ...codexDidNotAnswer, catalog: null };
};
