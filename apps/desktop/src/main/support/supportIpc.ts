import { storagePoolContactAddress } from "@zeke/shared/storagePool";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type SupportChannel } from "../../ipc.ts";
import { SystemBrowser } from "../accounts/Accounts.ts";

/**
 * The main process's handler for Help & support email requests, without
 * Electron: `index.ts` registers it with `ipcMain.handle`, and tests call
 * it directly. The window is not trusted: only an optional short topic
 * title is accepted and validated, while the recipient address and build
 * metadata stay owned by the main process.
 */

export const supportEmail = storagePoolContactAddress;

const maxTopicTitleLength = 120;

const noControlCharacters = Schema.makeFilter<string>((value) =>
  /\p{Cc}/u.test(value) ? "Topic titles cannot contain control characters." : undefined,
);

const TopicTitle = Schema.String.check(
  Schema.isMaxLength(maxTopicTitleLength),
  noControlCharacters,
);

const decodeContactSupport = Schema.decodeUnknownOption(
  Schema.Struct({
    topicTitle: Schema.optionalKey(TopicTitle),
  }),
);

export type SupportIpcHandlers = Record<SupportChannel, (input: unknown) => Effect.Effect<boolean>>;

/**
 * Formats the running app's build string matching `buildNameOf` in the
 * renderer (e.g. "Zeke 0.2.0 for Mac (Apple silicon)") so what the UI says
 * matches what is added to the support email body.
 */
export const supportBuildLabel = (version: string, platform: string, arch: string): string => {
  const osLabel =
    platform === "darwin"
      ? "Mac"
      : platform === "win32"
        ? "Windows"
        : platform === "linux"
          ? "Linux"
          : null;
  if (osLabel === null) {
    return `Zeke ${version}`;
  }
  const chip =
    platform === "darwin" && (arch === "arm64" || arch === "x64")
      ? arch === "arm64"
        ? " (Apple silicon)"
        : " (Intel)"
      : "";
  return `Zeke ${version} for ${osLabel}${chip}`;
};

/** Builds the `mailto:` URL opened in the system mail app for Help & support. */
export const buildSupportMailtoUrl = (options: {
  readonly topicTitle?: string | undefined;
  readonly buildLabel: string;
}): string => {
  const trimmedTopic = options.topicTitle?.trim();
  const subject =
    trimmedTopic !== undefined && trimmedTopic.length > 0
      ? `Zeke Desktop Help: ${trimmedTopic}`
      : "Zeke Desktop Help";
  const body = `Hi Zeke team,\n\n[Describe your question or issue here]\n\n---\nApp: ${options.buildLabel}\n`;
  return `mailto:${supportEmail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
};

export const makeSupportIpcHandlers = (buildLabel: string) =>
  Effect.gen(function* () {
    const browser = yield* SystemBrowser;

    const handlers: SupportIpcHandlers = {
      [IpcChannel.contactSupport]: (input) => {
        const request = decodeContactSupport(input);
        if (Option.isNone(request)) {
          return Effect.logWarning(
            "The window sent a support request that is not valid; nothing was opened.",
          ).pipe(Effect.as(false));
        }
        const url = buildSupportMailtoUrl({
          topicTitle: request.value.topicTitle,
          buildLabel,
        });
        return browser.open(url).pipe(
          Effect.as(true),
          Effect.catchTag("BrowserNotOpened", () =>
            Effect.logWarning("The mail app could not be opened for support.").pipe(
              Effect.as(false),
            ),
          ),
        );
      },
    };

    return handlers;
  });
