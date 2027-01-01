import { useSyncExternalStore } from "react";

const follow = (changed: () => void) => {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
};

/** Whether this computer has a network at all; it says nothing of any one server. */
export const useOnline = (): boolean => useSyncExternalStore(follow, () => navigator.onLine);
