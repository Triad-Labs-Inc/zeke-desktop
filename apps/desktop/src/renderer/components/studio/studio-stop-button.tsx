import { type ComponentProps, useLayoutEffect, useRef } from "react";
import { stopStudioThread } from "../../lib/studioThreadStop.ts";
import { Button } from "../ui/button.tsx";

/**
 * Stops a thread with everything inside it. The button goes once there is
 * nothing left to stop, and only then, if it had the focus, that moves on to
 * what `next` finds: something that a second press does nothing to.
 */
export function StudioStopButton({
  chatId,
  isForAll = false,
  next,
  ...props
}: {
  readonly chatId: string;
  /** It says that all of them stop, not the task this one shows. */
  readonly isForAll?: boolean;
  /** Keep it the same function: it is asked as the button goes. */
  readonly next: (button: HTMLElement) => HTMLElement | null | undefined;
} & Omit<ComponentProps<typeof Button>, "type" | "variant" | "onClick" | "ref">) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    return () => {
      if (button !== null && document.activeElement === button) next(button)?.focus();
    };
  }, [next]);
  return (
    <Button
      {...props}
      ref={ref}
      type="button"
      variant="ghost"
      onClick={() => stopStudioThread(chatId, isForAll)}
    />
  );
}
