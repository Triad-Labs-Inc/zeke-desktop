import { useCallback, useEffect, useRef, useState } from "react";
import type { ZoomStep, ZoomView } from "../../windowZoom.ts";

/**
 * The window's zoom, `undefined` until the main process answers, and the way
 * to change it. The View menu and its shortcuts change it too: every zoom
 * resizes the page, so the page asks again then. Only the answer to the
 * latest call is shown, so a slow one never brings an older size back.
 */
export function useWindowZoom() {
  const [zoom, setZoom] = useState<ZoomView>();
  const latest = useRef(0);
  const show = useCallback(async (call: Promise<ZoomView>) => {
    const id = ++latest.current;
    try {
      const view = await call;
      if (id === latest.current) setZoom(view);
    } catch (error) {
      console.error("The window's zoom did not answer", error);
    }
  }, []);
  useEffect(() => {
    const ask = () => void show(window.zeke.getZoom());
    ask();
    window.addEventListener("resize", ask);
    return () => window.removeEventListener("resize", ask);
  }, [show]);
  const change = (step: ZoomStep) => show(window.zeke.changeZoom(step));
  return { zoom, change };
}
