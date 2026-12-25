import { copyToClipboard } from "../../lib/clipboard.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { RowMenu } from "../docs-sidebar-rows.tsx";
import { DropdownMenuItem } from "../ui/dropdown-menu.tsx";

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

/** The open thread's ⋯ menu, last in the page header. */
export function StudioThreadHeaderMenu() {
  const chatId = useStudioStore((s) => (s.activeView === "chats" ? s.selectedChatId : null));
  return chatId === null ? null : (
    <RowMenu
      label="Actions for this thread"
      align="end"
      className="size-7 text-muted-foreground hover:text-foreground [&_svg]:size-4"
    >
      {() => <StudioCopyIdItem id={chatId} />}
    </RowMenu>
  );
}
