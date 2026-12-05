import type { DocumentAnswer, DocumentRequest } from "@zeke/shared";
import { FileTextIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { Editing } from "./use-channel-documents.tsx";
import { MessageText } from "./message-text.tsx";
import { Button } from "./ui/button.tsx";

type Version = Extract<DocumentAnswer, { kind: "Document" }>;
type List = Extract<DocumentAnswer, { kind: "Documents" }>;
export type DocumentDraft = Extract<DocumentRequest, { kind: "Save" }>;
type Props = {
  accountId: string;
  workspaceId: string;
  channelId: string;
  channelName: string;
  editing: Editing | undefined;
  change: (next: Editing | undefined, expected?: Editing) => void;
  openLink: (url: string) => void;
  expanded: boolean;
  toggleExpanded: () => void;
  close: () => void;
};

function exportMarkdown(title: string, body: string) {
  const url = URL.createObjectURL(
    new Blob(["# " + title + "\n\n" + body + "\n"], { type: "text/markdown" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = (title.trim() || "Untitled").replaceAll(/[^\p{L}\p{N} ._-]/gu, "_") + ".md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function ChannelDocuments({
  accountId,
  workspaceId,
  channelId,
  channelName,
  editing,
  change,
  openLink,
  expanded,
  toggleExpanded,
  close,
}: Props) {
  const [page, setPage] = useState<
    List | { kind: "Reading"; version: Version; historyBase?: number }
  >();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const draft = editing?.draft;
  const busy = loading || editing?.pending === true;
  const problem = editing?.problem ?? error;
  const conflict = editing?.conflict === true;
  const version = page?.kind === "Reading" ? page.version : undefined;
  const historyBase = page?.kind === "Reading" ? page.historyBase : undefined;
  const content = draft ?? version;
  const history = historyBase !== undefined;
  function edit(next: DocumentDraft) {
    change({ draft: next, pending: false, conflict, problem: editing?.problem ?? "" });
  }
  function discard() {
    change(undefined);
    setPage(undefined);
    setError("");
  }
  const needsList = !editing && !page;
  useEffect(() => {
    if (!needsList) return undefined;
    let active = true;
    void window.zeke
      .documents(accountId, workspaceId, channelId, { kind: "List" })
      .catch(() => null)
      .then((answer) => {
        if (!active) return;
        if (answer?.kind === "Documents") setPage(answer);
        else setError("Could not load channel docs.");
      });
    return () => {
      active = false;
    };
  }, [accountId, workspaceId, channelId, needsList]);
  async function run(request: DocumentRequest, preview = false) {
    const saving =
      request.kind === "Save" && editing
        ? { draft: request, pending: true, conflict: false, problem: "" }
        : undefined;
    if (saving) change(saving);
    else setLoading(true);
    setError("");
    const answer = await window.zeke
      .documents(accountId, workspaceId, channelId, request)
      .catch(() => null);
    setLoading(false);
    if (answer?.kind === "Document" || answer?.kind === "Documents") {
      if (saving) change(undefined, saving);
      setPage(
        answer.kind === "Documents"
          ? answer
          : {
              kind: "Reading",
              version: answer,
              ...(preview && historyBase !== undefined ? { historyBase } : {}),
            },
      );
      return;
    }
    const stale = answer?.kind === "Conflict";
    if (saving) {
      change(
        {
          ...saving,
          pending: false,
          conflict: stale,
          problem: stale
            ? "The saved version changed. Save a separate doc or discard edits to reopen the latest version."
            : "Could not confirm the save. Try again.",
        },
        saving,
      );
    } else
      setError(
        stale
          ? "The document changed. Return to live before restoring."
          : "Could not load this document. Try again.",
      );
  }
  const list = () => run({ kind: "List" });
  function read(number: number | null) {
    if (version)
      return run(
        { kind: "Read", documentId: version.documentId, version: number },
        number !== null,
      );
    return undefined;
  }
  return (
    <aside
      aria-label="Channel docs"
      className={
        (expanded ? "absolute inset-0 z-10 " : "w-[54%] min-w-0 shrink border-l ") +
        "flex flex-col bg-background text-[13px] leading-5"
      }
    >
      <header className="flex min-h-12 flex-wrap items-center gap-1 border-b px-4 py-2">
        <FileTextIcon className="size-4" />
        <span className="min-w-0 flex-1 truncate">
          #{channelName} / {content?.title || "Docs"}
        </span>
        {!draft && version && !history && (
          <Button
            size="md"
            variant="ghost"
            disabled={busy}
            onClick={() => setPage({ kind: "Reading", version, historyBase: version.latest })}
          >
            History
          </Button>
        )}
        <Button size="md" variant="ghost" onClick={toggleExpanded}>
          {expanded ? "Split view" : "Expand"}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Close docs" onClick={close}>
          <XIcon />
        </Button>
      </header>
      {problem && (
        <p role="alert" className="border-b px-5 py-3">
          {problem}
        </p>
      )}
      {!content ? (
        <DocumentList
          page={page?.kind === "Documents" ? page : undefined}
          channelName={channelName}
          busy={busy}
          problem={problem}
          edit={edit}
          run={run}
          list={list}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b bg-sidebar px-4 py-2">
            {draft ? (
              <>
                <span className="mr-auto text-xs">
                  Unsaved · Shared with #{channelName} on save
                </span>
                <Button size="md" variant="ghost" disabled={busy} onClick={discard}>
                  Discard edits
                </Button>
                <Button
                  size="md"
                  disabled={busy || !draft.title.trim()}
                  onClick={() =>
                    run(
                      conflict ? { ...draft, documentId: crypto.randomUUID(), base: null } : draft,
                    )
                  }
                >
                  {conflict ? "Save as new doc" : "Save version"}
                </Button>
              </>
            ) : (
              version && (
                <>
                  <span className="mr-auto text-xs">
                    Version {version.version} · {version.author ?? "Former member"} ·{" "}
                    {new Date(version.createdAt).toLocaleString()}
                  </span>
                  {history ? (
                    <>
                      <Button
                        size="md"
                        variant="outline"
                        disabled={busy || version.version === historyBase || conflict}
                        onClick={() =>
                          run({
                            kind: "Save",
                            documentId: version.documentId,
                            base: historyBase,
                            title: version.title,
                            body: version.body,
                          })
                        }
                      >
                        Restore as new version
                      </Button>
                      <Button size="md" disabled={busy} onClick={() => read(null)}>
                        Return to live
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="md" variant="ghost" disabled={busy} onClick={list}>
                        All docs
                      </Button>
                      <Button
                        size="md"
                        disabled={busy}
                        onClick={() =>
                          edit({
                            kind: "Save",
                            documentId: version.documentId,
                            base: version.version,
                            title: version.title,
                            body: version.body,
                          })
                        }
                      >
                        Edit
                      </Button>
                    </>
                  )}
                </>
              )
            )}
          </div>
          <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col overflow-auto px-9 py-8 select-text">
            {draft ? (
              <>
                <input
                  aria-label="Document title"
                  placeholder="Untitled"
                  maxLength={160}
                  readOnly={busy}
                  value={draft.title}
                  onChange={(e) => edit({ ...draft, title: e.target.value })}
                  className="mb-5 w-full font-display text-[26px]/8 font-bold"
                />
                <textarea
                  aria-label="Document Markdown"
                  placeholder="Write in Markdown…"
                  maxLength={100000}
                  readOnly={busy}
                  value={draft.body}
                  onChange={(e) => edit({ ...draft, body: e.target.value })}
                  className="min-h-32 flex-1 resize-none text-sm/6"
                />
              </>
            ) : (
              <>
                <h2 className="mb-5 font-display text-[26px]/8 font-bold wrap-anywhere">
                  {content.title}
                </h2>
                <div className="text-sm/6">
                  <MessageText text={content.body} onOpenLink={openLink} />
                </div>
              </>
            )}
          </div>
          <footer className="border-t bg-sidebar px-5 py-3 text-xs">
            {history && version && (
              <RevisionTimeline
                version={version.version}
                latest={historyBase}
                busy={busy}
                read={(next) => void read(next)}
              />
            )}
            <div className="flex items-center justify-between">
              <span>{content.body.match(/\S+/g)?.length ?? 0} words</span>
              <Button
                variant="ghost"
                size="md"
                onClick={() => exportMarkdown(content.title, content.body)}
              >
                Export Markdown
              </Button>
            </div>
          </footer>
        </>
      )}
    </aside>
  );
}

function RevisionTimeline({
  version,
  latest,
  busy,
  read,
}: {
  version: number;
  latest: number;
  busy: boolean;
  read: (version: number) => void;
}) {
  const [drag, setDrag] = useState<number>();
  const [pointing, setPointing] = useState(false);
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <span>
        Revision timeline · {drag ?? version} of {latest}
      </span>
      <Button
        size="md"
        variant="outline"
        disabled={busy || version <= 1}
        onClick={() => read(version - 1)}
      >
        Older
      </Button>
      <Button
        size="md"
        variant="outline"
        disabled={busy || version >= latest}
        onClick={() => read(version + 1)}
      >
        Newer
      </Button>
      <input
        className="w-full"
        aria-label="Version"
        type="range"
        min={1}
        max={latest}
        value={drag ?? version}
        disabled={busy}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setPointing(true);
        }}
        onPointerUp={(e) => {
          setPointing(false);
          setDrag(undefined);
          const next = Number(e.currentTarget.value);
          if (next !== version) read(next);
        }}
        onPointerCancel={() => {
          setPointing(false);
          setDrag(undefined);
        }}
        onChange={(e) => {
          const next = Number(e.target.value);
          if (pointing) setDrag(next);
          else read(next);
        }}
      />
    </div>
  );
}

function DocumentList({
  page,
  channelName,
  busy,
  problem,
  edit,
  run,
  list,
}: {
  page: List | undefined;
  channelName: string;
  busy: boolean;
  problem: string;
  edit: (draft: DocumentDraft) => void;
  run: (request: DocumentRequest) => Promise<void>;
  list: () => Promise<void>;
}) {
  return (
    <div className="mx-auto w-full max-w-3xl overflow-auto p-6">
      <div className="mb-5 flex items-center justify-between">
        <h2 className="font-display text-xl font-bold">Docs</h2>
        <Button
          size="md"
          variant="outline"
          disabled={busy || !page}
          onClick={() =>
            edit({
              kind: "Save",
              documentId: crypto.randomUUID(),
              base: null,
              title: "",
              body: "",
            })
          }
        >
          <PlusIcon />
          New doc
        </Button>
      </div>
      {page?.kind === "Documents" ? (
        <>
          {page.items.length === 0 && <p>Share a document with members of #{channelName}.</p>}
          {page.items.map((item) => (
            <Button
              key={item.documentId}
              variant="row"
              size="row"
              className="flex w-full items-center gap-3 py-3"
              disabled={busy}
              onClick={() => run({ kind: "Read", documentId: item.documentId, version: null })}
            >
              <FileTextIcon />
              <span className="min-w-0 flex-1 truncate">{item.title}</span>
              <span className="text-xs text-muted-foreground">
                v{item.version} · {new Date(item.createdAt).toLocaleDateString()}
              </span>
            </Button>
          ))}
        </>
      ) : problem ? (
        <Button disabled={busy} onClick={list}>
          Try again
        </Button>
      ) : (
        <p role="status">Loading docs…</p>
      )}
    </div>
  );
}
