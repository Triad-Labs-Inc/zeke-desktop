import { copyToClipboard } from "../../lib/clipboard.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { moveStudioThread } from "../../lib/studioThreadMove.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";
import { StudioThreadMoveItem } from "./studio-thread-move-item.tsx";

/** Copies the ID of a thread or project, by which any agent can find it. */
export function StudioCopyIdItem({ id }: { readonly id: string }) {
  return (
    <DropdownMenuItem
      onSelect={() => {
        void copyToClipboard(id, "Could not copy a Studio ID");
      }}
    >
      Copy ID
    </DropdownMenuItem>
  );
}

/** For a thread two or more levels down, which has no row in the sidebar to move it from. */
function OpenThreadMoveItem({ chatId }: { readonly chatId: string }) {
  const summary = useStudioStore((s) => s.chats.find(({ chat }) => chat.chatId === chatId));
  return summary === undefined ? null : (
    <StudioThreadMoveItem
      summary={summary}
      onMove={(to) => {
        void moveStudioThread(chatId, to);
      }}
    />
  );
}

/** The open thread's ⋯ menu, last in the page header. */
export function StudioThreadHeaderMenu() {
  const chatId = useStudioStore((s) => (s.activeView === "chats" ? s.selectedChatId : null));
  return chatId === null ? null : (
    <RowMenu
      label="Actions for this thread"
      align="end"
      className="size-7 text-muted-foreground hover:text-foreground [&_svg]:size-4"
    >
      {() => (
        <>
          <StudioCopyIdItem id={chatId} />
          <OpenThreadMoveItem chatId={chatId} />
        </>
      )}
    </RowMenu>
  );
}
