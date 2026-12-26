import {
  buildStudioAddressFeedbackPrompt,
  type StudioChatPrStatus,
  type StudioChatPullRequest,
  type StudioPrCheck,
  type StudioPrMergeMethod,
  studioPrUnavailableText,
} from "@zeke/shared/studioPrLoop";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleMinusIcon,
  CircleXIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import type { StudioCommitResult } from "../../../studioIpc.ts";
import { listStudioPrivateFileNames } from "@zeke/shared/studioPrivateFiles";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  changedFilesLabel,
  changedSummaryOf,
  selectGitBackedChatId,
} from "../../lib/studioGitReview.ts";
import { isStudioThreadSettled } from "../../lib/studioSettled.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { Switch } from "../ui/switch.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { StudioDiffCounts } from "./studio-diff-pane.tsx";
import { StudioSidePane } from "./studio-side-pane.tsx";

const mergeMethodLabels: Readonly<Record<StudioPrMergeMethod, string>> = {
  squash: "Squash",
  merge: "Merge",
  rebase: "Rebase",
};

/** Opens a PR or check link in the browser; only web links. */
const openLink = (url: string | null) => {
  if (url !== null && url.startsWith("https://")) {
    window.zeke.openMessageLink(url).catch(() => undefined);
  }
};

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="space-y-2 border-b border-border px-4 py-3.5">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

const checkIcons = {
  passed: { Icon: CircleCheckIcon, tone: "text-online" },
  failed: { Icon: CircleXIcon, tone: "text-diff-del-foreground" },
  skipped: { Icon: CircleMinusIcon, tone: "text-muted-foreground" },
  pending: { Icon: CircleDashedIcon, tone: "text-muted-foreground" },
} as const;

function CheckIconFor({ check }: { readonly check: StudioPrCheck }) {
  const { Icon, tone } = checkIcons[check.status];
  return <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", tone)} />;
}

const checkWords: Readonly<Record<StudioPrCheck["status"], string>> = {
  passed: "passed",
  failed: "failed",
  pending: "running",
  skipped: "skipped",
};

/** What a commit did with the private files Zeke had copied into the worktree. */
const privateFilesNotice = ({
  leftOut,
  addedByHook,
}: Pick<StudioCommitResult, "leftOut" | "addedByHook">): string | null => {
  if (addedByHook === null) {
    return "Committed, but Zeke couldn't check whether one of the repo's Git hooks added a private file. Look at the commit yourself. Zeke checks it again before it pushes.";
  }
  if (addedByHook.length > 0) {
    const it = addedByHook.length === 1 ? "it" : "them";
    return `This commit holds ${listStudioPrivateFileNames(addedByHook, 5)}, private and copied here by Zeke, because one of the repo's Git hooks added ${it}. Zeke won't push the commit until you take ${it} out.`;
  }
  return leftOut.length > 0
    ? `Committed without ${listStudioPrivateFileNames(leftOut, 5)}. Private files Zeke copied into this worktree stay out of commits.`
    : null;
};

const prStateLabel = (pr: StudioChatPullRequest): string =>
  pr.state === "merged"
    ? "Merged"
    : pr.state === "closed"
      ? "Closed"
      : pr.isDraft
        ? "Draft"
        : "Open";

/** The two-step merge: Merge PR only reveals this bar; Confirm merge sends the head the person saw. */
function MergeConfirmBar({
  pr,
  baseBranch,
  busy,
  onConfirm,
  onCancel,
}: {
  readonly pr: StudioChatPullRequest;
  readonly baseBranch: string;
  readonly busy: boolean;
  readonly onConfirm: (method: StudioPrMergeMethod) => void;
  readonly onCancel: () => void;
}) {
  const [method, setMethod] = useState<StudioPrMergeMethod>("squash");
  return (
    <div
      role="group"
      aria-label="Confirm merge"
      className="space-y-2.5 rounded-md border border-border bg-muted/40 p-3"
    >
      <p className="text-detail font-medium text-foreground">
        Merge PR #{pr.number} into {baseBranch}?
      </p>
      <SegmentedControl<StudioPrMergeMethod>
        aria-label="Merge method"
        on="page"
        value={method}
        onValueChange={(next) => {
          if (next === "squash" || next === "merge" || next === "rebase") {
            setMethod(next);
          }
        }}
      >
        {(["squash", "merge", "rebase"] as const).map((value) => (
          <SegmentedControlItem key={value} value={value} className="text-xs">
            {mergeMethodLabels[value]}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => onConfirm(method)}>
          Confirm merge
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function PullRequestStatus({
  chatId,
  status,
  pr,
  busy,
  onRun,
}: {
  readonly chatId: string;
  readonly status: StudioChatPrStatus;
  readonly pr: StudioChatPullRequest;
  readonly busy: boolean;
  readonly onRun: (work: () => Promise<string | null>) => void;
}) {
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, chatId));
  const actions = useStudioStore((s) => s.actions);
  const [confirmTarget, setConfirmTarget] = useState<{
    readonly prNumber: number;
    readonly headSha: string;
  } | null>(null);
  const confirming =
    confirmTarget !== null &&
    confirmTarget.prNumber === pr.number &&
    confirmTarget.headSha === pr.headSha;
  const feedback = pr.state === "open" ? buildStudioAddressFeedbackPrompt(pr) : null;
  const baseBranch = pr.baseBranch ?? status.baseBranch ?? "main";

  return (
    <>
      <Section title="Pull request">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => openLink(pr.url)}
            className="inline-flex items-center gap-1 rounded-sm text-detail font-medium text-link hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            PR #{pr.number}
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
          </button>
          <span
            data-pr-state={pr.state}
            className="rounded-full border border-border px-2 text-xs text-muted-foreground"
          >
            {prStateLabel(pr)}
          </span>
        </div>
        <p className="text-detail text-foreground">{pr.title}</p>
        {pr.state === "open" && status.aheadCount > 0 && !isSettled ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              onRun(async () => {
                const pushed = await actions.pushChatBranch(chatId);
                return pushed.ok ? null : pushed.message;
              })
            }
          >
            Push {status.aheadCount} new {status.aheadCount === 1 ? "commit" : "commits"}
          </Button>
        ) : null}
      </Section>

      {pr.checks.length > 0 ? (
        <Section title="Checks">
          <ul className="space-y-1.5">
            {pr.checks.map((check, index) => (
              <li
                key={`${check.name}-${index}`}
                data-check-status={check.status}
                className="flex items-center gap-2 text-detail"
              >
                <CheckIconFor check={check} />
                <span className="min-w-0 flex-1 truncate text-foreground">{check.name}</span>
                <span className="text-muted-foreground">{checkWords[check.status]}</span>
                {check.url !== null ? (
                  <button
                    type="button"
                    aria-label={`Details for ${check.name}`}
                    onClick={() => openLink(check.url)}
                    className="rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <ExternalLinkIcon aria-hidden="true" className="size-3" />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {pr.comments.length > 0 ? (
        <Section title="Review comments">
          <ul className="space-y-3">
            {pr.comments.map((comment) => (
              <li key={comment.id} className="space-y-1">
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{comment.author}</span>
                  {comment.path !== null ? (
                    <span className="truncate font-mono text-xs">
                      {comment.path}
                      {comment.line !== null ? `:${comment.line}` : ""}
                    </span>
                  ) : null}
                  {comment.url !== null ? (
                    <button
                      type="button"
                      aria-label={`Open comment by ${comment.author}`}
                      onClick={() => openLink(comment.url)}
                      className="ml-auto rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <ExternalLinkIcon aria-hidden="true" className="size-3" />
                    </button>
                  ) : null}
                </p>
                <p className="line-clamp-4 text-detail whitespace-pre-wrap text-foreground">
                  {comment.body}
                </p>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {pr.state === "open" && !isSettled ? (
        <div className="space-y-2.5 px-4 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            {feedback !== null ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  actions.setDraft(chatId, feedback);
                  actions.closePrPanel();
                  requestAnimationFrame(() => {
                    document
                      .querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Studio"]')
                      ?.focus();
                  });
                }}
              >
                Address feedback
              </Button>
            ) : null}
            {!confirming ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || pr.headSha === null}
                onClick={() => {
                  if (pr.headSha !== null) {
                    setConfirmTarget({ prNumber: pr.number, headSha: pr.headSha });
                  }
                }}
              >
                Merge PR
              </Button>
            ) : null}
          </div>
          {confirming && confirmTarget !== null ? (
            <MergeConfirmBar
              pr={pr}
              baseBranch={baseBranch}
              busy={busy}
              onCancel={() => setConfirmTarget(null)}
              onConfirm={(method) => {
                const pinnedSha = confirmTarget.headSha;
                const pinnedNumber = confirmTarget.prNumber;
                onRun(async () => {
                  const merged = await actions.mergeChatPr(chatId, {
                    prNumber: pinnedNumber,
                    expectedHeadSha: pinnedSha,
                    method,
                  });
                  setConfirmTarget(null);
                  if (!merged.ok) {
                    return merged.message;
                  }
                  return null;
                });
              }}
            />
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function OpenPrForm({
  chatId,
  status,
  defaultTitle,
  busy,
  onRun,
}: {
  readonly chatId: string;
  readonly status: StudioChatPrStatus;
  readonly defaultTitle: string;
  readonly busy: boolean;
  readonly onRun: (work: () => Promise<string | null>) => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const [title, setTitle] = useState(defaultTitle);
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const baseBranch = status.baseBranch ?? "main";
  return (
    <Section title="Open a pull request">
      <form
        data-studio-unsaved={title !== defaultTitle || body !== "" ? "" : undefined}
        className="space-y-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim().length === 0) {
            return;
          }
          onRun(async () => {
            const created = await actions.createChatPr(chatId, {
              title: title.trim(),
              body,
              baseBranch,
              draft,
            });
            return created.ok ? null : created.message;
          });
        }}
      >
        <Input aria-label="PR title" value={title} onValueChange={setTitle} placeholder="Title" />
        <Textarea
          aria-label="PR description"
          value={body}
          onValueChange={setBody}
          placeholder="What changed, and why (optional)"
          className="min-h-20 text-detail"
        />
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>
            Into <span className="font-mono text-foreground">{baseBranch}</span>
          </span>
          <label className="ml-auto flex items-center gap-2">
            <Switch checked={draft} onCheckedChange={setDraft} />
            Draft
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={busy || title.trim().length === 0}>
            Open PR
          </Button>
          {status.aheadCount > 0 || !status.hasUpstream ? (
            <span className="text-xs text-muted-foreground">Pushes the branch first.</span>
          ) : null}
        </div>
      </form>
    </Section>
  );
}

/**
 * The minimum GitHub loop for a coding thread (board 04): commit what changed,
 * push the branch, open a PR, follow its checks and review comments, and
 * merge it after an explicit confirmation. Without GitHub CLI, commit and
 * push still work and a calm note says what PRs need. A settled thread only
 * shows how its PR is doing.
 */
export const StudioPrPanel = memo(function StudioPrPanel() {
  const chatId = useStudioStore((s) => {
    const gitChatId = selectGitBackedChatId(s);
    return gitChatId !== null && s.prPanelChatId === gitChatId ? gitChatId : null;
  });
  // Keyed by thread: a commit message, error, or busy state never carries to another thread.
  return chatId === null ? null : <StudioPrPanelBody key={chatId} chatId={chatId} />;
});

function StudioPrPanelBody({ chatId }: { readonly chatId: string }) {
  const status = useStudioStore((s) => s.prStatuses[chatId]);
  const changes = useStudioStore((s) => changedSummaryOf(s, chatId));
  const chatTitle = useStudioStore((s) => {
    const chat =
      s.chatPages[chatId]?.chat ?? s.chats.find((entry) => entry.chat.chatId === chatId)?.chat;
    return chat?.title ?? "";
  });
  const isSettled = useStudioStore((s) => isStudioThreadSettled(s, chatId));
  const actions = useStudioStore((s) => s.actions);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ readonly chatId: string; readonly text: string } | null>(
    null,
  );
  const [message, setMessage] = useState("");
  const readSeqRef = useRef(0);

  const read = useCallback(
    (id: string, options?: { readonly preserveError?: boolean }) => {
      const seq = (readSeqRef.current += 1);
      return Promise.all([actions.refreshPrStatus(id), actions.refreshDiffSummary(id)]).then(
        ([result]) => {
          if (readSeqRef.current !== seq) {
            return;
          }
          if (!result.ok) {
            setError(result.message);
          } else if (options?.preserveError !== true) {
            setError(null);
          }
        },
      );
    },
    [actions],
  );

  const refresh = useCallback(
    (options?: { readonly preserveError?: boolean }) => {
      setLoading(true);
      void read(chatId, options).finally(() => setLoading(false));
    },
    [chatId, read],
  );

  const working = useStudioStore(
    (s) => s.chatPages[chatId]?.runs.some((run) => !isTerminalRunStatus(run.status)) === true,
  );
  const wasWorkingRef = useRef(working);

  // A fresh read each time the panel opens on a thread.
  useEffect(() => {
    void read(chatId);
  }, [chatId, read]);

  // Refresh PR status once a task in this thread finishes.
  useEffect(() => {
    const finished = wasWorkingRef.current && !working;
    wasWorkingRef.current = working;
    if (finished) {
      void read(chatId, { preserveError: true });
    }
  }, [working, chatId, read]);

  // Bounded refresh while the panel is open and an open PR is visible or window regains focus.
  // Schedule the next poll after the current read finishes so slow GitHub/gh reads never overlap.
  const hasOpenPr = status?.pr?.state === "open";
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (cancelled || !hasOpenPr) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) {
          return;
        }
        if (document.visibilityState !== "visible") {
          schedule();
          return;
        }
        void read(chatId, { preserveError: true }).finally(schedule);
      }, 30_000);
    };
    const onFocus = () => {
      void read(chatId, { preserveError: true });
    };
    window.addEventListener("focus", onFocus);
    schedule();
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [chatId, hasOpenPr, read]);

  const run = useCallback(
    (work: () => Promise<string | null>) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      void work()
        .then((failure) => {
          setError(failure);
          refresh({ preserveError: failure !== null });
        })
        .finally(() => setBusy(false));
    },
    [refresh],
  );

  const unavailable =
    status !== undefined ? studioPrUnavailableText(status.unavailableReason) : null;
  const canPush =
    status !== undefined &&
    !isSettled &&
    status.unavailableReason !== "on_default_branch" &&
    status.unavailableReason !== "no_remote" &&
    status.unavailableReason !== "no_git" &&
    status.branch !== null &&
    (status.aheadCount > 0 || !status.hasUpstream);
  const pr = status?.pr ?? null;

  return (
    <StudioSidePane
      label={isSettled ? "Pull request" : "Commit and PR"}
      defaultWidthPx={400}
      onClose={actions.closePrPanel}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2">
        <h2 className="text-sm font-semibold text-foreground">
          {isSettled ? "Pull request" : "Commit & PR"}
        </h2>
        {status?.branch !== null && status?.branch !== undefined ? (
          <span className="truncate font-mono text-xs text-muted-foreground">{status.branch}</span>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Refresh"
            disabled={loading}
            onClick={() => refresh()}
            className="text-muted-foreground"
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={cn(loading && "animate-spin motion-reduce:animate-none")}
            />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={isSettled ? "Close pull request" : "Close Commit & PR"}
            onClick={actions.closePrPanel}
            className="text-muted-foreground"
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {error !== null ? (
          <p
            role="alert"
            className="border-b border-border bg-muted/40 px-4 py-2 text-detail text-foreground"
          >
            {error}
          </p>
        ) : null}
        {notice?.chatId === chatId ? (
          <p
            role="status"
            className="border-b border-border bg-muted/40 px-4 py-2 text-detail wrap-anywhere text-foreground"
          >
            {notice.text}
          </p>
        ) : null}

        {status === undefined ? (
          <div className="flex items-center justify-center p-8 text-detail text-muted-foreground">
            <LoaderCircleIcon aria-hidden="true" className="mr-2 size-4 animate-spin" />
            Reading this branch…
          </div>
        ) : (
          <>
            {status.hasUncommittedChanges && !isSettled ? (
              <Section title="Commit changes">
                {changes !== null ? (
                  <p className="flex items-center gap-2 text-detail text-foreground">
                    {changedFilesLabel(changes)}
                    <StudioDiffCounts
                      additions={changes.totalAdditions}
                      deletions={changes.totalDeletions}
                      className="text-xs"
                    />
                  </p>
                ) : null}
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const text = message.trim();
                    if (text.length === 0) {
                      return;
                    }
                    run(async () => {
                      const committed = await actions.commitChatChanges(chatId, text);
                      if (committed.ok) {
                        setMessage("");
                        const told = privateFilesNotice(committed.data);
                        if (told !== null) {
                          setNotice({ chatId, text: told });
                        }
                        return null;
                      }
                      return committed.message;
                    });
                  }}
                >
                  <Input
                    aria-label="Commit message"
                    value={message}
                    onValueChange={setMessage}
                    placeholder="What this change does"
                  />
                  <Button type="submit" size="sm" disabled={busy || message.trim().length === 0}>
                    Commit
                  </Button>
                </form>
              </Section>
            ) : null}

            {pr === null || pr.state !== "open" ? (
              <>
                {canPush && (!status.available || pr !== null) ? (
                  <Section title="Push">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          const pushed = await actions.pushChatBranch(chatId);
                          return pushed.ok ? null : pushed.message;
                        })
                      }
                    >
                      Push branch
                    </Button>
                  </Section>
                ) : null}
                {status.available && !isSettled && (pr === null || pr.state === "closed") ? (
                  <OpenPrForm
                    key={chatId}
                    chatId={chatId}
                    status={status}
                    defaultTitle={chatTitle}
                    busy={busy}
                    onRun={run}
                  />
                ) : null}
              </>
            ) : null}

            {pr !== null ? (
              <PullRequestStatus chatId={chatId} status={status} pr={pr} busy={busy} onRun={run} />
            ) : null}

            {unavailable !== null ? (
              <p
                data-pr-unavailable={status.unavailableReason ?? undefined}
                className="px-4 py-3.5 text-detail text-muted-foreground"
              >
                {unavailable}
              </p>
            ) : null}
          </>
        )}
      </div>
    </StudioSidePane>
  );
}
