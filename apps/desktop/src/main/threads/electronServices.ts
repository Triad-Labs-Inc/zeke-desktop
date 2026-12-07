import { Layer } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { sendToAppWindows } from "../appWindows.ts";
import { FollowedThreadsListener } from "./FollowedThreads.ts";
import { encodeFollowedThreadsView } from "./followedThreadsIpc.ts";

/** Sends every new followed-threads view to the app's windows. */
export const electronFollowedThreadsListener = (appPageUrl: string) =>
  Layer.succeed(
    FollowedThreadsListener,
    FollowedThreadsListener.of({
      changed: (view) =>
        sendToAppWindows(
          appPageUrl,
          IpcChannel.followedThreadsChanged,
          encodeFollowedThreadsView(view),
        ),
    }),
  );
