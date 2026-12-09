import { useEffect, useRef } from "react";

/** Whether the calling component still shows: a late answer then sets nothing. */
export const useMounted = () => {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
};
