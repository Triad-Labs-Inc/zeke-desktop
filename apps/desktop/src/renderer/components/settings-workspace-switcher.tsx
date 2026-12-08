import { CheckIcon, ChevronsUpDownIcon } from "lucide-react";
import { useId, useState } from "react";
import { roleName } from "../lib/roles.ts";
import { type AccountsController, accountStatusLabel } from "../lib/useAccounts.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import {
  type AccountWorkspace,
  allWorkspaces,
  entryKey,
  findSelectedEntry,
} from "../lib/workspaces.ts";
import { cn } from "../lib/utils.ts";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "./ui/command.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { WorkspaceAvatar, workspaceIconSrc } from "./workspace-avatar.tsx";

const cardClass =
  "flex w-full min-w-0 items-center gap-2 rounded-[9px] border border-sidebar-border bg-background px-2.5 py-2 text-left";

/**
 * The selected workspace at the top of Settings' "Workspace settings":
 * its picture, name, and the person's role there. With more than one
 * workspace it is a button, "1 of 6" under the name, that opens a list of
 * the active account's workspaces to search, under that Google account and
 * its sign-in status. Choosing another keeps Settings open on it
 * (`switchWorkspace`): on the same section, unless the role there does not
 * list it. The rail's picker and every other move still close Settings.
 */
export function SettingsWorkspaceSwitcher({
  accounts,
  workspaces,
  settings,
}: {
  accounts: AccountsController;
  workspaces: WorkspacesController;
  settings: SettingsController;
}) {
  const [open, setOpen] = useState(false);
  const titleId = useId();
  const selected = findSelectedEntry(workspaces.view);
  if (selected === undefined) {
    return null;
  }
  const entries = allWorkspaces(workspaces.view);
  const selectedKey = entryKey(selected);
  const position = entries.findIndex((entry) => entryKey(entry) === selectedKey) + 1;
  const role = roleName[selected.workspace.role];
  const account = accounts.view?.accounts.find((each) => each.id === selected.accountId);
  const avatar = (entry: AccountWorkspace) => (
    <WorkspaceAvatar
      name={entry.workspace.name}
      src={workspaceIconSrc(accounts.view, entry.accountId, entry.workspace)}
      className="size-[22px] shrink-0 rounded-sm bg-sidebar-primary text-[10px]/3 font-bold text-sidebar-primary-foreground"
    />
  );
  const summary = (line: string) => (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate text-xs/4 font-semibold text-sidebar-foreground">
        {selected.workspace.name}
      </span>
      <span className="truncate text-[11px]/[14px] text-muted-foreground">{line}</span>
    </span>
  );

  if (entries.length <= 1 || position === 0) {
    return (
      <div className={cardClass}>
        {avatar(selected)}
        {summary(role)}
      </div>
    );
  }

  const choose = (value: unknown) => {
    const entry = entries.find((each) => entryKey(each) === value);
    setOpen(false);
    if (entry === undefined || entryKey(entry) === selectedKey) {
      return;
    }
    settings.switchWorkspace(entry);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Switch workspace: ${selected.workspace.name}, ${role}, ${position} of ${entries.length}`}
            className={cn(
              cardClass,
              "hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            )}
          />
        }
      >
        {avatar(selected)}
        {summary(`${role} · ${position} of ${entries.length}`)}
        <ChevronsUpDownIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
      </PopoverTrigger>
      <PopoverContent
        // ui-sdk names the panel after its trigger unless told otherwise.
        aria-labelledby={titleId}
        initialFocus='[data-slot="command-input"]'
        side="bottom"
        align="start"
        className="w-[260px] rounded-xl p-2"
      >
        <h2 id={titleId} className="sr-only">
          Switch workspace
        </h2>
        <Command onAction={choose}>
          <CommandInput aria-label="Search workspaces" placeholder="Search workspaces…" />
          <CommandList aria-label="Workspaces" className="max-h-72 overflow-y-auto">
            <CommandGroup>
              <CommandGroupLabel className="truncate">
                {account === undefined
                  ? "Workspaces"
                  : `${account.email} · ${accountStatusLabel[account.status]}`}
              </CommandGroupLabel>
              {entries.map((entry) => {
                const key = entryKey(entry);
                const current = key === selectedKey;
                return (
                  <CommandItem
                    key={key}
                    value={key}
                    label={entry.workspace.name}
                    aria-label={`${entry.workspace.name}, ${roleName[entry.workspace.role]}${current ? ", current workspace" : ""}`}
                    className="h-auto gap-2 py-1.5"
                  >
                    {avatar(entry)}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[13px]/4 font-medium">
                        {entry.workspace.name}
                      </span>
                      <span className="truncate text-[11px]/[14px] text-muted-foreground">
                        {roleName[entry.workspace.role]}
                      </span>
                    </span>
                    {current ? (
                      <CheckIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    ) : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
          <CommandEmpty>No workspace matches.</CommandEmpty>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
