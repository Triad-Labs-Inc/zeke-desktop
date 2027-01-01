import { useEffect, useRef, useState } from "react";
import { useMounted } from "./useMounted.ts";
import { useWaiting } from "./useWaiting.ts";

/**
 * A dialog that stays until its one choice is saved, or main takes too long to say. Called where the
 * dialog is opened from, which outlasts what is in it.
 */
export function useDialogSave<Choice>({
  open,
  onOpenChange,
  onSave,
  onRefusedUnseen,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** `null` once saved, else why not. */
  onSave: (choice: Choice) => Promise<string | null>;
  /** Refused after the person closed the dialog, so it has to be said elsewhere. */
  onRefusedUnseen: (message: string) => void;
}) {
  const { waiting, now, during } = useWaiting();
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useMounted();
  const isOpen = useRef(open);
  useEffect(() => {
    isOpen.current = open;
  }, [open]);

  const changeOpen = (next: boolean) => {
    if (!next && now.current === "saving") {
      return;
    }
    setNotice(null);
    // A refusal can come before the next effect runs.
    isOpen.current = next;
    onOpenChange(next);
  };
  const save = async (choice: Choice) => {
    if (now.current !== null) {
      return;
    }
    setNotice(null);
    const refused = await during(onSave(choice));
    if (!mounted.current) {
      return;
    }
    if (!isOpen.current) {
      if (refused !== null) {
        onRefusedUnseen(refused);
      }
    } else if (refused === null) {
      onOpenChange(false);
    } else {
      setNotice(refused);
    }
  };
  return { waiting, notice, changeOpen, save };
}
