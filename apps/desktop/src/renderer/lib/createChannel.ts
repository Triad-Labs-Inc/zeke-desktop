import { createContext } from "react";

/**
 * Opens the window's one Create channel dialog (`CreateChannelProvider`).
 * `from` takes the focus back when it closes, if it is still there; left
 * out, whatever had the focus does. `null` for whoever may not create
 * channels (a guest), and outside the app shell, where nothing opens: the
 * ways in show only when it is set.
 */
export type OpenCreateChannel = (from?: HTMLElement | null) => void;

export const CreateChannelContext = createContext<OpenCreateChannel | null>(null);
