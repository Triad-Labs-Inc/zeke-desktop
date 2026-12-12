import type { DocRole, DocShareTarget } from "@zeke/shared";
import { FileTextIcon, LockIcon, PlusIcon, UsersIcon } from "lucide-react";
import { type ReactNode, use, useId, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import {
  type ConversationDocRow,
  type ConversationDocs,
  docsTabHeading,
} from "../lib/conversationDocs.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import type { ConversationDocsTab, ConversationTab } from "../lib/useConversationDocsTab.ts";
import { useNow } from "../lib/useNow.ts";
import { cn } from "../lib/utils.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { OpenDocContext } from "./doc-message-card.tsx";
import { Notice } from "./notice.tsx";
import { RoleSelect } from "./doc-share-menu.tsx";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";

/**
 * A channel's, a one-to-one's or the notes' Messages and Docs tabs, and
 * what Docs lists (boards A5, A6, A7). Which docs, and the words of each
 * row's right column, come from `conversationDocs.ts`.
 */

/** The tab bar under the header: Messages, and Docs with how many. */
export function ConversationTabs({
  tabs,
  docs,
  panelId,
}: {
  tabs: ConversationDocsTab;
  docs: ConversationDocs;
  panelId: string;
}) {
  const tab = (value: ConversationTab, label: string, count?: number) => {
    const selected = tabs.tab === value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-label={count !== undefined && count > 0 ? `${label} (${count})` : undefined}
        aria-controls={selected ? panelId : undefined}
        onClick={() => tabs.select(value)}
        className={cn(
          "flex items-center gap-1.5 border-b-2 text-[13px]/[18px] focus-visible:outline-2 focus-visible:outline-ring",
          selected
            ? "border-foreground font-semibold text-foreground"
            : "border-transparent font-medium text-muted-foreground hover:text-foreground",
        )}
      >
        {label}
        {count !== undefined && count > 0 ? (
          <span className="rounded-full bg-muted px-1.5 py-px text-[11px]/3.5 font-medium text-muted-foreground">
            {count}
          </span>
        ) : null}
      </button>
    );
  };
  return (
    <div role="tablist" className="flex h-[34px] shrink-0 gap-5 border-b border-border px-6">
      {tab("messages", "Messages")}
      {tab("docs", "Docs", docs.count)}
    </div>
  );
}

/** What the Docs tab shows in place of the messages. */
export function ConversationDocsPanel({
  id,
  entry,
  docs,
  notices,
  creating,
  onNewDoc,
}: {
  id: string;
  entry: AccountWorkspace;
  docs: ConversationDocs;
  notices: ReactNode;
  /** Whether a new doc is on its way: New doc waits for it. */
  creating: boolean;
  /** Creates a Private doc and opens it in Docs: why not, or `null` once done. */
  onNewDoc: () => Promise<string | null>;
}) {
  const now = useNow(60_000);
  // Kept here, not in the Docs sidebar's notice: Notes shows the main sidebar.
  const [createError, setCreateError] = useState<string | null>(null);
  const createDoc = async () => {
    setCreateError(null);
    setCreateError(await onNewDoc());
  };
  const newDoc = (
    <HeaderButton onClick={() => void createDoc()} disabled={creating}>
      New doc
    </HeaderButton>
  );
  const createNotice =
    createError === null ? null : (
      <div className="pb-3 text-[13px]/4">
        <Notice text={createError} />
      </div>
    );
  return (
    <section
      id={id}
      role="tabpanel"
      aria-label="Docs"
      className="flex min-w-0 flex-1 flex-col overflow-y-auto px-6 pt-5 pb-2.5"
    >
      <div className="flex flex-col gap-2 pb-3 empty:hidden">{notices}</div>
      {createNotice}
      {docs.kind === "notes" && docs.count === 0 ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-[12.5px]/[18px] text-muted-foreground">No docs yet.</p>
          {newDoc}
        </div>
      ) : (
        <>
          <div className="flex items-center justify-between pb-3">
            <p className="text-[12.5px]/[18px] text-muted-foreground">{docsTabHeading(docs)}</p>
            {docs.kind === "notes" ? (
              newDoc
            ) : docs.shareable.length > 0 ? (
              <ShareADoc
                entry={entry}
                target={
                  docs.place.kind === "channel"
                    ? { kind: "channel", channelId: docs.place.channelId }
                    : { kind: "user", userId: docs.place.userId }
                }
                placeName={docs.place.kind === "channel" ? `#${docs.place.name}` : docs.place.name}
                shareable={docs.shareable}
              />
            ) : null}
          </div>
          {docs.kind === "notes" ? (
            <>
              {docs.privateRows.length > 0 ? (
                <>
                  <SectionLabel icon={<LockIcon aria-hidden="true" className="size-3" />}>
                    Private
                  </SectionLabel>
                  <DocRows rows={docs.privateRows} now={now} wide />
                </>
              ) : null}
              {docs.sharedRows.length > 0 ? (
                <>
                  <SectionLabel
                    icon={<UsersIcon aria-hidden="true" className="size-[13px]" />}
                    divided={docs.privateRows.length > 0}
                  >
                    Shared
                  </SectionLabel>
                  <DocRows rows={docs.sharedRows} now={now} wide />
                </>
              ) : null}
            </>
          ) : (
            <DocRows rows={docs.rows} now={now} showOwner />
          )}
        </>
      )}
    </section>
  );
}

function SectionLabel({
  icon,
  divided = false,
  children,
}: {
  icon: ReactNode;
  divided?: boolean;
  children: ReactNode;
}) {
  return (
    <h2
      className={cn(
        "flex items-center gap-1.5 pb-2 text-xs/4 font-semibold text-muted-foreground [&_svg]:stroke-2",
        divided ? "border-t border-border pt-6" : "pt-1",
      )}
    >
      {icon}
      {children}
    </h2>
  );
}

/** The rows of one list; each opens its doc in Docs. */
function DocRows({
  rows,
  now,
  showOwner = false,
  wide = false,
}: {
  rows: ReadonlyArray<ConversationDocRow>;
  now: number;
  /** Whether each row says who shared it (a channel's or a one-to-one's list). */
  showOwner?: boolean;
  /** The notes' wider right column, for who each doc is shared with. */
  wide?: boolean;
}) {
  const openDoc = use(OpenDocContext);
  return (
    <ul className="flex flex-col pb-6 last:pb-0">
      {rows.map(({ doc, audience }) => {
        const then = Date.parse(doc.editedAt);
        const changed = Number.isNaN(then) ? "Changed" : `Changed ${relativeTime(then, now)}`;
        return (
          <li key={doc.id} className="border-t border-border last:border-b">
            <button
              type="button"
              onClick={() => openDoc?.(doc.id)}
              className="flex h-14 w-full items-center gap-3 text-left hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40">
                <FileTextIcon aria-hidden="true" className="size-4" strokeWidth={1.75} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-px">
                <span className="truncate text-[13.5px]/[18px] font-semibold text-foreground">
                  {docTitleOf(doc.title)}
                </span>
                <span className="truncate text-xs/4 text-muted-foreground">
                  {showOwner ? `Shared by ${doc.ownerName} · ${changed}` : changed}
                </span>
              </span>
              <span
                className={cn(
                  "shrink-0 truncate text-right text-[12.5px]/4 text-muted-foreground",
                  wide ? "w-60" : "w-40",
                )}
              >
                {audience}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function HeaderButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled: boolean;
  children: ReactNode;
}) {
  return (
    <Button
      variant="outline"
      onClick={onClick}
      disabled={disabled}
      className="h-7 gap-1.5 rounded-[7px] border-border px-2.5 text-[12.5px]/4 font-medium"
    >
      <PlusIcon aria-hidden="true" strokeWidth={2} className="size-[13px]!" />
      {children}
    </Button>
  );
}

/**
 * "Share a doc": one of the person's own docs not yet shared here, with
 * the role it gives, shared with this channel or person in one step.
 */
function ShareADoc({
  entry,
  target,
  placeName,
  shareable,
}: {
  entry: AccountWorkspace;
  target: DocShareTarget;
  placeName: string;
  shareable: ReadonlyArray<DocEncoded>;
}) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState<DocRole>(target.kind === "channel" ? "view" : "edit");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const share = async (docId: string) => {
    if (busy) {
      return;
    }
    setBusy(true);
    let message = "Zeke could not share that doc. Try again.";
    try {
      const answer = await window.zeke.shareDoc(
        entry.accountId,
        entry.workspace.id,
        docId,
        target,
        role,
      );
      if (answer.status === "done") {
        setProblem(null);
        setOpen(false);
        return;
      }
      message = answer.message;
    } catch (cause) {
      console.error("Could not share the doc", cause);
    } finally {
      setBusy(false);
    }
    setProblem(message);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setProblem(null);
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            aria-haspopup="dialog"
            className="h-7 gap-1.5 rounded-[7px] border-border px-2.5 text-[12.5px]/4 font-medium"
          />
        }
      >
        <PlusIcon aria-hidden="true" strokeWidth={2} className="size-[13px]!" />
        Share a doc
      </PopoverTrigger>
      <PopoverContent
        aria-labelledby={headingId}
        side="bottom"
        align="end"
        className="flex w-80 flex-col gap-2 rounded-xl p-2 shadow-lg"
      >
        <div className="flex items-center justify-between gap-2 pl-2">
          <p id={headingId} className="truncate text-sm/5 font-semibold text-foreground">
            Share with {placeName}
          </p>
          <RoleSelect role={role} onRole={setRole} />
        </div>
        <ul className="flex max-h-64 flex-col overflow-y-auto">
          {shareable.map((doc) => (
            <li key={doc.id}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void share(doc.id)}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px]/5 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
              >
                <FileTextIcon
                  aria-hidden="true"
                  className="size-[15px] shrink-0 text-muted-foreground"
                  strokeWidth={1.9}
                />
                <span className="truncate">{docTitleOf(doc.title)}</span>
              </button>
            </li>
          ))}
        </ul>
        {problem === null ? null : (
          <p role="alert" className="px-2 text-xs/4 text-destructive">
            {problem}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
