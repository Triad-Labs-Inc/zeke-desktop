import { memo, type SyntheticEvent, useCallback, useLayoutEffect, useRef } from "react";
import { isFocusNowhere } from "../../lib/studioQuestionFocus.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { StudioStoreState } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { studioColumnClass, studioGutterClass } from "./studio-chat-layout.ts";
import { StudioComposer } from "./studio-composer.tsx";

/** As long as a slow double-click takes. */
const secondPressMs = 500;

/** Whether a thread is not among the active ones and not read yet, or could not be: it may be settled. */
const isUnread = ({
  selectedChatId: chatId,
  snapshotLoaded,
  chatPages,
  chats,
}: StudioStoreState): boolean =>
  chatId !== null &&
  snapshotLoaded &&
  chatPages[chatId] === undefined &&
  !chats.some(({ chat }) => chat.chatId === chatId);

/** Tells as it goes whether it still had the focus, which goes with it. */
function ReopenButton({
  chatId,
  onGone,
}: {
  readonly chatId: string;
  /** Keep it the same function: it is called whenever this one changes. */
  readonly onGone: (chatId: string, hadFocus: boolean) => void;
}) {
  const reopenChat = useStudioStore((s) => s.actions.reopenChat);
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current;
    return () => onGone(chatId, button !== null && document.activeElement === button);
  }, [chatId, onGone]);
  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      size="sm"
      pendingAnnouncement="Reopening"
      onClick={() => reopenChat(chatId)}
      className="ml-auto"
    >
      Reopen
    </Button>
  );
}

/** Under the open conversation: the message box, or in its place that the thread is settled. */
export const StudioMessageBox = memo(function StudioMessageBox() {
  const chatId = useStudioStore((s) => s.selectedChatId);
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, s.selectedChatId));
  const isHidden = useStudioStore(isUnread);
  const area = useRef<HTMLDivElement>(null);
  /** The thread whose Reopen had the focus as it went. */
  const focusFrom = useRef<string | null>(null);
  const boxBackAt = useRef(Number.NEGATIVE_INFINITY);
  const noteGone = useCallback((from: string, hadFocus: boolean) => {
    focusFrom.current = hadFocus ? from : null;
  }, []);

  useLayoutEffect(() => {
    const from = focusFrom.current;
    focusFrom.current = null;
    if (isSettled || from === null || from !== chatId || !isFocusNowhere()) return;
    boxBackAt.current = performance.now();
    const box = area.current?.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message Studio"]',
    );
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
  }, [isSettled, chatId]);

  /** The second of two quick presses on Reopen must not send what the box still held, or take the focus out of it. */
  const dropSecondPress = (event: SyntheticEvent) => {
    if (performance.now() - boxBackAt.current > secondPressMs) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      ref={area}
      className="contents"
      onMouseDownCapture={dropSecondPress}
      onClickCapture={dropSecondPress}
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" || event.key === " ") dropSecondPress(event);
      }}
    >
      {isSettled || isHidden ? null : <StudioComposer />}
      <div
        data-studio-settled-bar={isSettled ? "" : undefined}
        className={
          isSettled
            ? cn("shrink-0 overflow-hidden pb-4.5 short:pb-2", studioGutterClass)
            : "sr-only"
        }
      >
        <div
          className={cn(
            isSettled && [
              studioColumnClass,
              studioCardClass,
              "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2",
            ],
          )}
        >
          {/* Always there, as a screen reader only tells of what changes in one. */}
          <p role="status" className="min-w-0 text-detail text-foreground">
            {isSettled ? <span key={chatId}>This thread is settled.</span> : null}
          </p>
          {isSettled && chatId !== null ? <ReopenButton chatId={chatId} onGone={noteGone} /> : null}
        </div>
      </div>
    </div>
  );
});
