import { useEffect, useRef } from "react";

/** False once the component is gone, so a late answer does not close a newer dialog. */
export function useMounted() {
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
