import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { CustomEmojiListener } from "./CustomEmoji.ts";
import { encodeCustomEmojiView } from "./customEmojiIpc.ts";

/**
 * The Electron implementation of the custom emoji's listener, through
 * `appWindows.ts`; tests provide their own.
 */

/** Sends every new custom emoji view to the app's windows. */
export const electronCustomEmojiListener = (appPageUrl: string) =>
  Layer.succeed(
    CustomEmojiListener,
    CustomEmojiListener.of({
      changed: (view) =>
        sendToAppWindows(appPageUrl, IpcChannel.customEmojiChanged, encodeCustomEmojiView(view)),
    }),
  );
