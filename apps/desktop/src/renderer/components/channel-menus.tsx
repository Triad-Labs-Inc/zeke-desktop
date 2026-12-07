import type { WorkspaceRole } from "@zeke/shared";
import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { CompassIcon, HashIcon, PlusIcon } from "lucide-react";
import { useContext } from "react";
import { CreateChannelContext } from "../lib/createChannel.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The ways into Create channel and Browse channels beside the sidebar's
 * Channels section: the "+" menu in its heading, and the Browse channels
 * row under its channels. Each shows only for who may: creating for
 * whoever `CreateChannelContext` lets, browsing for `canBrowseChannels`
 * (never a guest).
 */

/**
 * The "+" in the Channels heading: Create a channel and Browse channels,
 * each once the menu has closed, so the dialog or the page takes the
 * focus after the menu gave it back. Nothing for who may do neither.
 */
export function ChannelsAddMenu({
  role,
  pages,
}: {
  role: WorkspaceRole;
  pages: WorkspacePageController;
}) {
  const openCreateChannel = useContext(CreateChannelContext);
  const afterMenu = useAfterMenuClose();
  const browsable = canBrowseChannels(role);
  if (openCreateChannel === null && !browsable) {
    return null;
  }
  const label = "Add channels";
  return (
    <DropdownMenu
      onOpenChange={afterMenu.onOpenChange}
      onOpenChangeComplete={afterMenu.onOpenChangeComplete}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  ref={afterMenu.trigger}
                  variant="ghost"
                  size="icon"
                  aria-label={label}
                  className="size-6 shrink-0 text-muted-foreground [&_svg]:size-3.5"
                />
              }
            />
          }
        >
          <PlusIcon aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-52">
        {openCreateChannel === null ? null : (
          <DropdownMenuItem onSelect={() => afterMenu.afterClose(() => openCreateChannel())}>
            <PlusIcon aria-hidden="true" className="text-muted-foreground" />
            Create a channel
          </DropdownMenuItem>
        )}
        {browsable ? (
          <DropdownMenuItem
            onSelect={() => afterMenu.afterClose(() => pages.go("browse-channels"))}
          >
            <CompassIcon aria-hidden="true" className="text-muted-foreground" />
            Browse channels
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The Browse channels row under the sidebar's channels, a page button like
 * Members: on screen while Browse channels is (`aria-current="page"`), with
 * a quiet count of the active channels the person is in.
 */
export function BrowseChannelsRow({
  pages,
  joinedCount,
  className,
}: {
  pages: WorkspacePageController;
  joinedCount: number;
  className: string;
}) {
  return (
    <button
      type="button"
      aria-current={pages.page === "browse-channels" ? "page" : undefined}
      onClick={() => pages.go("browse-channels")}
      className={cn(className, "text-muted-foreground aria-[current=page]:text-sidebar-foreground")}
    >
      <HashIcon aria-hidden="true" className="size-3.5!" />
      <span className="min-w-0 flex-1 truncate">Browse channels</span>
      <span aria-hidden="true" className="shrink-0 font-mono text-[11px]/4 text-muted-foreground">
        {joinedCount}
      </span>
      <span className="sr-only">
        , {joinedCount === 1 ? "in 1 channel" : `in ${joinedCount} channels`}
      </span>
    </button>
  );
}
