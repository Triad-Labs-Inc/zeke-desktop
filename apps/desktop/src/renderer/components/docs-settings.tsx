import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { DocsAnswer, WorkspacePublicDocLinksEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { publicLinkCountWords, turnedOnWords, turnOffAllWords } from "../lib/publicDocLinks.ts";
import { isWorkspaceSectionListed } from "../lib/settingsSections.ts";
import type { DocsController } from "../lib/useDocs.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsRow } from "./settings-rows.tsx";
import { sectionHeadingClass } from "./sidebar.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Settings' Docs section (board A9), for the selected workspace's owners
 * and admins (`canManagePublicDocLinks`; the server decides):
 *
 * - Sharing: "Allow public links", the workspace's switch. Off turns
 *   every doc's link off at once, so while any is on it asks first; with
 *   none on, and turning it on, it saves at once. It shows the server's
 *   answer, and waits while a change is out.
 * - Public links: every doc with a link on, by title, with who turned it
 *   on and when, and Turn off for each, even a doc the person cannot
 *   open. Never a doc's text or a link's address.
 *
 * The list is read while the section is on screen: again when the
 * workspace's switch changes (another admin), when the docs list's public
 * links change, when the window gets focus, and every 15 seconds while the
 * window is shown and no change is out (another member's new link). A
 * change whose answer a newer read or change overtook reads it again once
 * it is done, so a link turned off never stays listed. A read that fails
 * after one worked keeps the last list and says so.
 *
 * The switch waits for the first read: off may turn off links it has not
 * seen. If that read failed, off still asks, without a count.
 *
 * Someone who may not change them (a role changed while the section is
 * open) is told so, with no switch and no list.
 */
export function DocsSettings({
  workspaces,
  docs,
}: {
  workspaces: WorkspacesController;
  docs: DocsController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  if (selected === undefined) {
    return null;
  }
  if (!isWorkspaceSectionListed("docs", selected.workspace.role)) {
    return (
      <p className="text-muted-foreground">Only owners and admins can change these settings.</p>
    );
  }
  // Which listed docs have a link on: a change reads the Settings list again.
  const linkedDocs = (docs.workspace?.docs ?? [])
    .filter((doc) => doc.hasPublicLink)
    .map((doc) => doc.id)
    .join(",");
  return (
    <PublicLinksSettings
      key={`${selected.accountId}:${selected.workspace.id}`}
      accountId={selected.accountId}
      workspaceId={selected.workspace.id}
      workspaceEnabled={selected.workspace.publicDocLinksEnabled !== false}
      linkedDocs={linkedDocs}
    />
  );
}

type PublicLinks = WorkspacePublicDocLinksEncoded;

const refreshEveryMs = 15_000;

function PublicLinksSettings({
  accountId,
  workspaceId,
  workspaceEnabled,
  linkedDocs,
}: {
  accountId: string;
  workspaceId: string;
  /** The switch as the workspaces list has it, until the section's own read answers. */
  workspaceEnabled: boolean;
  linkedDocs: string;
}) {
  const switchTitleId = useId();
  const switchDescriptionId = useId();
  const sharingHeadingId = useId();
  const listHeadingId = useId();
  const [links, setLinks] = useState<PublicLinks | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  const [confirmingOff, setConfirmingOff] = useState(false);
  // Counts every read and every change: only the latest one's answer is shown.
  const latest = useRef(0);
  // An answer that comes after the section closed reads nothing again.
  const mounted = useRef(false);

  const load = useCallback(() => {
    const turn = ++latest.current;
    void window.zeke.listWorkspacePublicDocLinks(accountId, workspaceId).then((answer) => {
      if (latest.current !== turn) {
        return;
      }
      if (answer.status === "done") {
        setLinks(answer.value);
        setLoadError(null);
      } else {
        setLoadError(answer.message);
      }
    });
  }, [accountId, workspaceId]);

  // What else says the list may have changed: the workspace's switch, and
  // which listed docs have a link. Read once per change of either.
  const changeToken = `${workspaceEnabled}|${linkedDocs}`;
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    if (readFor.current === changeToken) {
      return;
    }
    readFor.current = changeToken;
    load();
  }, [load, changeToken]);

  useEffect(() => {
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  // Read by the refresh timer, so it skips a read while a change is out.
  const changing = useRef(false);
  useEffect(() => {
    changing.current = switching || revoking.size > 0;
  }, [switching, revoking]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden" && !changing.current) {
        load();
      }
    }, refreshEveryMs);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      // Answers that come back after the section closed change nothing, and
      // a section shown again (React's development remount) reads again.
      mounted.current = false;
      latest.current += 1;
      readFor.current = null;
    };
  }, []);

  /**
   * Shows a change's answer. One a newer read or change overtook reads the
   * list again instead: that read may have started before this change was
   * done, and would show what it changed.
   */
  const applyChange = (turn: number, answer: DocsAnswer<PublicLinks>) => {
    if (!mounted.current) {
      return;
    }
    if (answer.status === "error") {
      setActionError(answer.message);
      // The list may be out of date (a link already off): read it again.
      load();
      return;
    }
    setActionError(null);
    if (latest.current === turn) {
      setLinks(answer.value);
      setLoadError(null);
    } else {
      load();
    }
  };

  const setEnabled = (enabled: boolean) => {
    setSwitching(true);
    const turn = ++latest.current;
    void window.zeke
      .setWorkspacePublicDocLinks(accountId, workspaceId, enabled)
      .then((answer) => applyChange(turn, answer))
      .finally(() => setSwitching(false));
  };

  const revoke = (docId: string) => {
    setRevoking((current) => new Set(current).add(docId));
    const turn = ++latest.current;
    void window.zeke
      .revokeWorkspacePublicDocLink(accountId, workspaceId, docId)
      .then((answer) => applyChange(turn, answer))
      .finally(() =>
        setRevoking((current) => {
          const next = new Set(current);
          next.delete(docId);
          return next;
        }),
      );
  };

  const enabled = links?.enabled ?? workspaceEnabled;
  const listed = links?.links ?? [];

  // Off before the first read answered could turn off links no one saw.
  const firstReadPending = links === null && loadError === null;

  const onSwitch = (next: boolean) => {
    // A failed first read leaves the count unknown: ask anyway.
    if (!next && (links === null || listed.length > 0)) {
      setConfirmingOff(true);
      return;
    }
    setEnabled(next);
  };
  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby={sharingHeadingId} className="flex flex-col gap-2">
        <h2 id={sharingHeadingId} className={sectionHeadingClass}>
          Sharing
        </h2>
        <SettingsCard className="gap-0 py-0">
          <SettingsRow
            titleId={switchTitleId}
            descriptionId={switchDescriptionId}
            title="Allow public links"
            description="Anyone who can edit a doc can turn on a link that anyone can read, without signing in."
          >
            <Switch
              aria-labelledby={switchTitleId}
              aria-describedby={switchDescriptionId}
              checked={enabled}
              disabled={switching || firstReadPending}
              onCheckedChange={onSwitch}
            />
          </SettingsRow>
        </SettingsCard>
      </section>
      <section aria-labelledby={listHeadingId} className="flex flex-col gap-2">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id={listHeadingId} className={sectionHeadingClass}>
            Public links
          </h2>
          {listed.length > 0 ? (
            <p className="text-xs text-muted-foreground">{publicLinkCountWords(listed.length)}</p>
          ) : null}
        </div>
        <SettingsCard className="gap-0 py-0">
          {links === null ? (
            loadError === null ? (
              <p className="py-3.5 text-detail text-muted-foreground">Loading…</p>
            ) : (
              <div className="py-3.5">
                <Notice text={loadError} />
              </div>
            )
          ) : listed.length === 0 ? (
            <p className="py-3.5 text-detail text-muted-foreground">
              {enabled
                ? "No docs have a public link."
                : "Public links are turned off for this workspace."}
            </p>
          ) : (
            <ul aria-labelledby={listHeadingId} className="flex flex-col divide-y">
              {listed.map((link) => {
                const title = docTitleOf(link.title);
                return (
                  <li key={link.docId} className="flex items-center gap-4 py-3.5">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <p className="truncate text-sm font-medium text-foreground">{title}</p>
                      <p className="truncate text-detail text-muted-foreground">
                        {turnedOnWords(link.enabledByName, link.enabledAt)}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Turn off public link for ${title}`}
                      disabled={revoking.has(link.docId)}
                      onClick={() => revoke(link.docId)}
                      className="w-[84px] shrink-0 rounded-sm text-right text-detail font-medium text-destructive hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50 disabled:hover:no-underline"
                    >
                      Turn off
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </SettingsCard>
      </section>
      <Notice text={actionError ?? (links === null ? null : loadError)} />
      <TurnOffAllDialog
        open={confirmingOff}
        count={links === null ? null : listed.length}
        onOpenChange={setConfirmingOff}
        onConfirm={() => setEnabled(false)}
      />
    </div>
  );
}

/** Asks before the workspace's switch turns off links that are on. */
function TurnOffAllDialog({
  open,
  count,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  /** `null` when the list could not be read. */
  count: number | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  // Kept while it closes, so its words do not change during the close.
  const [shownCount, setShownCount] = useState(count);
  if (open && count !== shownCount) {
    setShownCount(count);
  }
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="sm:max-w-[440px]">
        <AlertDialogHeader>
          <AlertDialogTitle>Turn off public links?</AlertDialogTitle>
          <AlertDialogDescription>{turnOffAllWords(shownCount)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" action={onConfirm}>
            Turn off public links
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
