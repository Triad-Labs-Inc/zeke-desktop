import type { DocRole, DocShareTarget } from "@zeke/shared";
import {
  CheckIcon,
  ChevronDownIcon,
  GlobeIcon,
  HashIcon,
  LockIcon,
  SearchIcon,
  UsersIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type {
  DocDetailsEncoded,
  DocEncoded,
  DocShareSlackPerson,
  DocsAnswer,
} from "../../docsIpc.ts";
import {
  candidateKey,
  type DocShareSources,
  entryKey,
  entryName,
  entryTarget,
  roleWords,
  type ShareCandidate,
  shareCandidates,
  shareRoles,
} from "../lib/docShare.ts";
import { docTitleOf, sharedWithWords } from "../lib/docsSidebar.ts";
import { useComboboxActive } from "../lib/useComboboxActive.ts";
import { useCopyFeedback } from "../lib/useCopyFeedback.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

/**
 * The Share button and its menu for whoever may edit the doc, from the
 * boards "A1 · Share", "A2 · Roles", "A3 · Public link" and "A10 ·
 * Picking who". Its owner adds a person or a channel with a role, changes
 * or removes each entry's role, and stops sharing it at once (which also
 * turns its public link off). Every editor turns the public link on
 * or off and copies it; an editor who is not the owner sees one line
 * saying turning it on notifies the owner. While the workspace has public
 * links turned off (Settings › Docs), there is no Turn on, only one line
 * saying so. No other explanatory text: only names, roles and plain
 * actions.
 */

/** How long typing settles before people only on Slack are asked for. */
const slackSearchDelayMs = 200;

/**
 * The doc's details (its access list) as the owner sees them, read again
 * whenever `version` changes (the list heard the doc changed; see
 * {@link docDetailsVersion}) and when `readAgain` is called (the Share
 * menu opened: another device may have changed the list without changing
 * the doc's row). A read answered after a newer one started, or after the
 * menu set newer details (`setDetails`), is dropped. `failure` is why the
 * latest read failed, or `null`; details read before stay. Channel entries
 * carry `memberIds` only with `channelMembers` (the move dialog's counts).
 */
export function useDocDetails(
  accountId: string,
  workspaceId: string,
  docId: string,
  version: string | null,
  { channelMembers = false }: { readonly channelMembers?: boolean } = {},
) {
  const [details, setDetailsState] = useState<DocDetailsEncoded | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Counts every read and every write: only the latest one's answer is kept.
  const latest = useRef(0);
  const readAgain = useCallback(() => {
    const turn = ++latest.current;
    const answered = (answer: DocsAnswer<DocDetailsEncoded>) => {
      if (latest.current !== turn) return;
      if (answer.status === "done") {
        setDetailsState(answer.value);
        setFailure(null);
      } else {
        setFailure(answer.message);
      }
    };
    window.zeke
      .getDocDetails(accountId, workspaceId, docId, { channelMembers })
      .then(answered, (cause: unknown) => {
        console.error("Reading a doc's sharing failed", cause);
        answered({ status: "error", message: detailsNotRead });
      });
  }, [accountId, workspaceId, docId, channelMembers]);
  useEffect(() => {
    if (version === null) {
      return undefined;
    }
    readAgain();
    return () => {
      latest.current += 1;
    };
  }, [readAgain, version]);
  const setDetails = useCallback((next: DocDetailsEncoded) => {
    latest.current += 1;
    setDetailsState(next);
    setFailure(null);
  }, []);
  return [details, setDetails, readAgain, failure] as const;
}

const detailsNotRead = "Zeke could not read who has this doc. Try again.";

/** What, in a doc's row, changes when its access list may have: its details are read again. */
export const docDetailsVersion = (
  doc: Pick<DocEncoded, "updatedAt" | "isShared" | "hasPublicLink" | "sharedChannelIds">,
) =>
  `${doc.updatedAt} ${String(doc.isShared)} ${String(doc.hasPublicLink)} ${doc.sharedChannelIds.join(" ")}`;

export function DocShareButton({
  entry,
  title,
  isOwner,
  details,
  onDetails,
  onOpen,
  sources,
}: {
  entry: AccountWorkspace;
  title: string;
  /** Its owner sees the access list too; another editor only the public link. */
  isOwner: boolean;
  details: DocDetailsEncoded | null;
  onDetails: (details: DocDetailsEncoded) => void;
  /** The menu opened: its details are read again. */
  onOpen: () => void;
  sources: DocShareSources;
}) {
  const headingId = useId();
  return (
    <Popover
      onOpenChange={(open) => {
        if (open) {
          onOpen();
        }
      }}
    >
      <PopoverTrigger render={<Button size="sm" aria-haspopup="dialog" />}>Share</PopoverTrigger>
      <PopoverContent
        aria-labelledby={headingId}
        side="bottom"
        align="end"
        className={sharePopoverClass}
      >
        <ShareMenu
          headingId={headingId}
          entry={entry}
          title={title}
          isOwner={isOwner}
          details={details}
          onDetails={onDetails}
          sources={sources}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The "Shared with" cell of a doc in Personal (board 18): the same Share
 * menu, from the list. The doc's details are read only while it is open.
 * In a narrow row, where the words are in the second line, it is an icon.
 */
export function SharedWithButton({
  entry,
  doc,
  sources,
  onOpenChange,
  focusAfter,
  children,
}: {
  entry: AccountWorkspace;
  /** A prose doc of the person's own, outside any Space. */
  doc: DocEncoded;
  sources: DocShareSources;
  /** The menu opened, or finished closing. */
  onOpenChange: (open: boolean) => void;
  /** Where the focus goes as it closes; `null` for this button. */
  focusAfter: () => HTMLElement | null;
  /** Whom it is shared with. */
  children: ReactNode;
}) {
  const headingId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [details, setDetails, , failure] = useDocDetails(
    entry.accountId,
    entry.workspace.id,
    doc.id,
    open ? docDetailsVersion(doc) : null,
  );
  const { names, more } = sharedWithWords(doc);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpenChange(true);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onOpenChange(false);
      }}
    >
      <PopoverTrigger
        render={
          <button
            ref={trigger}
            type="button"
            aria-haspopup="dialog"
            aria-label={`Sharing of ${docTitleOf(doc.title)}: ${names}${more === 0 ? "" : ` and ${more} more`}`}
            className={cn(
              "-ml-1.5 flex h-8 max-w-full min-w-0 items-center gap-2 rounded-sm px-1.5 text-left",
              "@max-[760px]:ml-0 @max-[760px]:px-2 group-data-[narrow]/space:ml-0 group-data-[narrow]/space:px-2",
              "hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-expanded:bg-accent",
            )}
          />
        }
      >
        <span className="flex min-w-0 items-center gap-2 @max-[760px]:hidden group-data-[narrow]/space:hidden">
          {children}
        </span>
        <UsersIcon
          aria-hidden="true"
          className="hidden size-4 shrink-0 text-muted-foreground @max-[760px]:block group-data-[narrow]/space:block"
        />
      </PopoverTrigger>
      <PopoverContent
        aria-labelledby={headingId}
        side="bottom"
        align="start"
        finalFocus={() => focusAfter() ?? trigger.current}
        className={sharePopoverClass}
      >
        <ShareMenu
          headingId={headingId}
          entry={entry}
          title={doc.title}
          isOwner
          details={details}
          onDetails={setDetails}
          sources={sources}
        />
        {details === null && failure !== null ? (
          <p role="alert" className="px-2 pb-1.5 text-detail text-destructive">
            {failure}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

const sharePopoverClass = "flex w-[400px] flex-col rounded-xl p-2 shadow-lg";

export function ShareMenu({
  headingId,
  entry,
  title,
  isOwner,
  details,
  onDetails,
  sources,
}: {
  /** The header's id, which names the menu. */
  headingId: string;
  entry: AccountWorkspace;
  title: string;
  isOwner: boolean;
  details: DocDetailsEncoded | null;
  onDetails: (details: DocDetailsEncoded) => void;
  sources: DocShareSources;
}) {
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<DocRole>("edit");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const slackPeople = useSlackPeople(entry, query);
  const entries = details?.entries ?? [];
  const candidates = shareCandidates({
    query,
    people: sources.people,
    channels: sources.channels,
    slackPeople,
    entries,
  });
  const docId = details?.id;

  const run = async (call: (docId: string) => Promise<DocsAnswer<DocDetailsEncoded>>) => {
    if (docId === undefined || busy) {
      return false;
    }
    setBusy(true);
    const answer = await call(docId);
    setBusy(false);
    if (answer.status === "error") {
      setProblem(answer.message);
      return false;
    }
    setProblem(null);
    onDetails(answer.value);
    return true;
  };
  const account = entry.accountId;
  const workspace = entry.workspace.id;
  const share = (target: DocShareTarget, newRole: DocRole) =>
    run((id) => window.zeke.shareDoc(account, workspace, id, target, newRole));
  const pick = async (candidate: ShareCandidate) => {
    if (candidate.kind === "slack") {
      return;
    }
    const target: DocShareTarget =
      candidate.kind === "user"
        ? { kind: "user", userId: candidate.userId }
        : { kind: "channel", channelId: candidate.channelId };
    if (await share(target, role)) {
      setQuery("");
    }
  };

  return (
    <>
      <p
        id={headingId}
        className="flex h-[30px] items-center px-2 text-sm font-semibold text-foreground"
      >
        <span className="truncate">Share “{docTitleOf(title)}”</span>
      </p>
      {isOwner ? (
        <>
          <div className="relative flex gap-2 pt-1">
            <SharePicker
              query={query}
              onQuery={setQuery}
              candidates={candidates}
              onPick={(candidate) => void pick(candidate)}
            />
            <RoleSelect role={role} onRole={setRole} />
          </div>
          <div className="flex flex-col pt-2.5 pb-1.5">
            <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">Who can open this</p>
            <ul className="flex max-h-64 flex-col overflow-y-auto">
              <li className="flex h-10 items-center gap-2.5 px-2">
                <InitialAvatar
                  userId={entry.accountId}
                  name={details?.ownerName ?? "You"}
                  size="quote"
                />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">You</span>
                <span className="text-detail text-muted-foreground">Owner</span>
              </li>
              {entries.map((each) => (
                <li key={entryKey(each)} className="flex h-10 items-center gap-2.5 px-2">
                  {each.kind === "user" ? (
                    <InitialAvatar userId={each.userId} name={each.name} size="quote" />
                  ) : (
                    <ChannelTile />
                  )}
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{each.name}</span>
                  <EntryRoleMenu
                    name={entryName(each)}
                    role={each.role}
                    onRole={(next) => void share(entryTarget(each), next)}
                    onRemove={() =>
                      void run((id) =>
                        window.zeke.unshareDoc(account, workspace, id, entryTarget(each)),
                      )
                    }
                  />
                </li>
              ))}
            </ul>
            {entries.length > 0 || details?.hasPublicLink === true ? (
              <Button
                variant="ghost"
                disabled={busy}
                className="mx-1 mt-1 justify-start text-destructive hover:text-destructive"
                onClick={() => void run((id) => window.zeke.makeDocPrivate(account, workspace, id))}
              >
                <LockIcon aria-hidden="true" />
                Stop sharing
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="px-2 pb-1.5 text-detail text-destructive">
          {problem}
        </p>
      )}
      <PublicLinkSection
        link={details?.publicLink ?? null}
        isOwner={isOwner}
        allowed={entry.workspace.publicDocLinksEnabled !== false}
        ready={details !== null && !busy}
        onTurn={(enabled) =>
          void run((id) => window.zeke.setDocPublicLink(account, workspace, id, enabled))
        }
      />
    </>
  );
}

type PublicLink = NonNullable<DocDetailsEncoded["publicLink"]>;

/**
 * The menu's foot (board A3): "Public link" and Turn on while it is off;
 * once on, its address to copy, what it gives, and Turn off link. An
 * editor who is not the owner is told the owner hears of it. While the
 * workspace allows no public links, an off link has no Turn on.
 */
function PublicLinkSection({
  link,
  isOwner,
  allowed,
  ready,
  onTurn,
}: {
  link: PublicLink | null;
  isOwner: boolean;
  /** The workspace allows public links (`publicDocLinksEnabled`). */
  allowed: boolean;
  /** The details are read and no change is on its way. */
  ready: boolean;
  onTurn: (enabled: boolean) => void;
}) {
  const globe = (
    <GlobeIcon
      aria-hidden="true"
      strokeWidth={1.8}
      className="size-[18px] shrink-0 text-muted-foreground"
    />
  );
  if (link === null) {
    return (
      <div
        className={cn(
          "flex items-center gap-2.5 px-2 pt-3 pb-1.5",
          isOwner && "border-t border-border",
        )}
      >
        {globe}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-sm font-medium">Public link</span>
          {!allowed ? (
            <span className="text-detail text-muted-foreground">
              Public links are turned off for this workspace.
            </span>
          ) : isOwner ? null : (
            <span className="text-detail text-muted-foreground">
              Turning this on notifies the doc owner.
            </span>
          )}
        </span>
        {allowed ? (
          <Button variant="outline" disabled={!ready} onClick={() => onTurn(true)}>
            Turn on
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div
      className={cn("flex flex-col gap-2.5 px-2 pt-3 pb-1.5", isOwner && "border-t border-border")}
    >
      <div className="flex items-start gap-2.5">
        {globe}
        <span className="flex min-w-0 flex-col">
          <span className="text-sm font-medium">Public link is on</span>
          <span className="text-detail text-muted-foreground">
            Anyone with the link can read the latest version.
          </span>
        </span>
      </div>
      {/* A new address starts a new "Copied". */}
      <PublicLinkAddress key={link.url} url={link.url} />
      <div className="flex items-center justify-between gap-2">
        <span className="text-detail text-muted-foreground">Read only. No sign-in needed.</span>
        <button
          type="button"
          disabled={!ready}
          onClick={() => onTurn(false)}
          className="shrink-0 text-detail font-semibold text-destructive hover:underline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 disabled:hover:no-underline"
        >
          Turn off link
        </button>
      </div>
    </div>
  );
}

/** The link's address without its scheme (the whole one on hover), and Copy link. */
function PublicLinkAddress({ url }: { url: string }) {
  const { result, copy } = useCopyFeedback("Could not copy a doc's public link", {
    reportFailure: true,
  });
  return (
    <div className="flex items-center gap-2">
      <span
        title={url}
        className="flex h-[34px] min-w-0 flex-1 items-center rounded-lg border border-border bg-muted/40 px-2.5"
      >
        <span className="truncate font-mono text-detail">{url.replace(/^https?:\/\//, "")}</span>
      </span>
      <Button onClick={() => void copy(url)} className="shrink-0">
        {result === "copied" ? "Copied" : result === "failed" ? "Could not copy" : "Copy link"}
      </Button>
    </div>
  );
}

/** People only on Slack whose name holds `query`, asked for once typing settles. */
function useSlackPeople(entry: AccountWorkspace, query: string) {
  const [people, setPeople] = useState<ReadonlyArray<DocShareSlackPerson>>([]);
  const trimmed = query.trim();
  useEffect(() => {
    if (trimmed === "") {
      return undefined;
    }
    let live = true;
    const timer = setTimeout(() => {
      void window.zeke
        .searchDocShareSlackPeople(entry.accountId, entry.workspace.id, trimmed)
        .then((found) => {
          if (live) {
            setPeople(found);
          }
        });
    }, slackSearchDelayMs);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [entry.accountId, entry.workspace.id, trimmed]);
  return trimmed === "" ? [] : people;
}

/** The search box and, while it holds words, one mixed list under it (board A10). */
function SharePicker({
  query,
  onQuery,
  candidates,
  onPick,
}: {
  query: string;
  onQuery: (query: string) => void;
  candidates: ReadonlyArray<ShareCandidate>;
  onPick: (candidate: ShareCandidate) => void;
}) {
  const listId = useId();
  const pickable = candidates.filter((candidate) => candidate.kind !== "slack");
  const { active, setActiveKey, onKey } = useComboboxActive(pickable, candidateKey);
  const open = query.trim() !== "" && candidates.length > 0;
  // Escape clears the words first; the next one closes the menu.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    onKey(event, { open, query, onPick, onQuery });
  };
  return (
    <>
      <label className="flex h-[34px] min-w-0 flex-1 items-center gap-2 rounded-lg border border-border px-2.5 focus-within:border-foreground">
        <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            open && active !== null ? `${listId}-${candidateKey(active)}` : undefined
          }
          aria-label="Add a person or a channel"
          placeholder="Add a person or a channel"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
        />
      </label>
      {open ? (
        <ul
          id={listId}
          role="listbox"
          aria-label="People and channels"
          className="absolute top-full left-0 z-10 mt-1 flex w-[284px] flex-col rounded-lg border border-border bg-popover p-1.5 shadow-lg"
        >
          {candidates.map((candidate) => {
            const key = candidateKey(candidate);
            const isActive = active !== null && candidateKey(active) === key;
            return (
              <li
                key={key}
                id={`${listId}-${key}`}
                role="option"
                aria-selected={isActive}
                aria-disabled={candidate.kind === "slack" ? true : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => candidate.kind !== "slack" && setActiveKey(key)}
                onClick={() => onPick(candidate)}
                className={cn(
                  "flex items-center gap-2.5 rounded-sm px-2 py-[7px]",
                  candidate.kind === "slack" ? "cursor-default" : "cursor-pointer",
                  isActive && "bg-muted",
                )}
              >
                <CandidateRow candidate={candidate} />
              </li>
            );
          })}
        </ul>
      ) : null}
    </>
  );
}

function CandidateRow({ candidate }: { candidate: ShareCandidate }) {
  if (candidate.kind === "user") {
    return (
      <>
        <InitialAvatar userId={candidate.userId} name={candidate.name} size="quote" />
        <span className="min-w-0 truncate text-sm font-medium">{candidate.name}</span>
      </>
    );
  }
  if (candidate.kind === "channel") {
    return (
      <>
        <ChannelTile isPrivate={candidate.visibility === "private"} />
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-sm font-medium">{candidate.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">
            {candidate.memberCount === 1 ? "1 person" : `${candidate.memberCount} people`}
          </span>
        </span>
      </>
    );
  }
  // Greyed by colour, not opacity: someone only on Slack cannot open docs.
  return (
    <>
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
      >
        {candidate.name.trim().charAt(0).toUpperCase()}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-sm font-medium text-muted-foreground">{candidate.name}</span>
        <span className="text-xs text-muted-foreground">Only on Slack. Use the public link.</span>
      </span>
    </>
  );
}

function ChannelTile({ isPrivate = false }: { isPrivate?: boolean }) {
  const Icon = isPrivate ? LockIcon : HashIcon;
  return (
    <span
      aria-hidden="true"
      className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
    >
      <Icon className="size-3.5" />
    </span>
  );
}

/** The role new entries get: "Can edit ▾". */
export function RoleSelect({
  role,
  onRole,
  lines,
}: {
  role: DocRole;
  onRole: (role: DocRole) => void;
  /** Each role explained in one line under its name (a Space's roles, board A5). */
  lines?: Readonly<Record<DocRole, string>>;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" className="gap-1" />}>
        {roleWords[role]}
        <ChevronDownIcon
          aria-hidden="true"
          strokeWidth={2.4}
          className="size-3! text-muted-foreground"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent className={lines === undefined ? "w-44" : "w-[296px] p-1.5"}>
        {shareRoles.map((each) => (
          <RoleItem
            key={each}
            role={each}
            selected={each === role}
            onRole={onRole}
            line={lines?.[each]}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** An entry's role trigger and its menu (board A2): the roles, then "Remove <name>". */
function EntryRoleMenu({
  name,
  role,
  onRole,
  onRemove,
}: {
  name: string;
  role: DocRole;
  onRole: (role: DocRole) => void;
  onRemove: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={`${roleWords[role]}, ${name}`}
            className="gap-1 px-1.5"
          />
        }
      >
        {roleWords[role]}
        <ChevronDownIcon
          aria-hidden="true"
          strokeWidth={2.4}
          className="size-3! text-muted-foreground"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-56">
        {shareRoles.map((each) => (
          <RoleItem
            key={each}
            role={each}
            selected={each === role}
            onRole={(next) => next !== role && onRole(next)}
          />
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={onRemove}>
          Remove {name}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RoleItem({
  role,
  selected,
  onRole,
  line,
}: {
  role: DocRole;
  selected: boolean;
  onRole: (role: DocRole) => void;
  line?: string | undefined;
}) {
  return (
    <DropdownMenuItem
      onClick={() => onRole(role)}
      {...(line === undefined ? {} : { label: roleWords[role], description: line })}
      className={cn(selected && "font-semibold", line !== undefined && "py-[7px]")}
    >
      <span className="flex-1">{roleWords[role]}</span>
      {selected ? <CheckIcon aria-hidden="true" strokeWidth={2.4} /> : <span className="size-4" />}
    </DropdownMenuItem>
  );
}
