import { type RefObject, useEffect, useRef } from "react";

/** A ref that is true while the component is mounted and false once it is gone. */
export function useMounted(): RefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    // Set again because React's StrictMode runs effects twice in
    // development, calling the cleanup in between.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
