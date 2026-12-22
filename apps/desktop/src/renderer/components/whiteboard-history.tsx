import type { BoardCardHost, BoardPictureHost } from "@zeke/board-editor";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useBoardCanvas } from "../lib/boardCanvas.ts";
import { docCapabilitiesOf } from "../lib/docCapabilities.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useDocSessionValue } from "../lib/useDocSession.ts";
import { type DocVersionPreview, useDocVersions } from "../lib/useDocVersions.ts";
import { useEscapeToGoBack } from "../lib/useEscapeToGoBack.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { DocHistoryPanel, VersionPreviewFrame } from "./doc-history-panel.tsx";
import type { DocumentFrameState } from "./document-frame.tsx";

/** A whiteboard's History in its page: whether it is open, its panel, and a version shown. */
export interface WhiteboardHistory {
  readonly isOpen: boolean;
  /** Opens or closes it; `null` for who may not edit the board. */
  readonly toggle: (() => void) | null;
  readonly panel: ReactNode;
  /** The version previewed in the board's place; `null` for none. */
  readonly cover: ReactNode;
}

const footnote =
  "A version is never written over the whiteboard. To bring back something that was removed, open an earlier version as a new whiteboard, copy it from there and paste it here.";

/**
 * A board's History beside it, for who may edit it, as a deck's: a version
 * is previewed read-only in the board's place, and opens as a new private
 * board of the person's own. The live board is never touched. A role
 * dropping below edit, or the board going, closes it for good. At most
 * one of it and the comments shows, as on a deck.
 */
export function useWhiteboardHistory({
  entry,
  docs,
  docId,
  frame,
  pictures,
  cards,
  commentsOpen,
  closeComments,
}: {
  entry: AccountWorkspace;
  docs: DocsController;
  docId: string;
  frame: DocumentFrameState;
  pictures: BoardPictureHost;
  cards: BoardCardHost | null;
  commentsOpen: boolean;
  closeComments: () => void;
}): WhiteboardHistory {
  const listedRole = frame.doc?.role;
  const canSeeHistory = useDocSessionValue(
    frame.store,
    (snapshot) => docCapabilitiesOf(snapshot.state, listedRole).canSeeHistory,
  );
  const [wanted, setWanted] = useState(false);
  if (wanted && !canSeeHistory) {
    setWanted(false);
  }
  // The comments opening (their button, a pin, the Inbox) closes the History, in that render.
  const [commentsWereOpen, setCommentsWereOpen] = useState(commentsOpen);
  if (commentsWereOpen !== commentsOpen) {
    setCommentsWereOpen(commentsOpen);
    if (commentsOpen && wanted) {
      setWanted(false);
    }
  }
  const isOpen = wanted && canSeeHistory && frame.gone === null;
  const versions = useDocVersions({
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    docId,
    kind: "whiteboard",
    open: isOpen,
  });
  // `null` once the page is gone: a copy that answers later does not pull the person to it.
  const shownDocId = useRef<string | null>(docId);
  useEffect(() => {
    shownDocId.current = docId;
    return () => {
      shownDocId.current = null;
    };
  }, [docId]);
  const openAsNew = async (versionId: string) => {
    const answer = await versions.openAsNewDoc(versionId);
    if (!answer.ok) {
      return answer.error;
    }
    if (shownDocId.current === docId) {
      setWanted(false);
      docs.open(answer.doc.id);
    }
    return null;
  };
  const preview = isOpen ? versions.preview : null;
  return {
    isOpen,
    toggle: canSeeHistory
      ? () => {
          if (!wanted) closeComments();
          setWanted(!wanted);
        }
      : null,
    panel: isOpen ? (
      <DocHistoryPanel
        versions={versions}
        currentTitle={frame.title}
        onClose={() => setWanted(false)}
        footnote={footnote}
      />
    ) : null,
    cover:
      preview === null || cards === null ? null : (
        <WhiteboardVersionPreview
          preview={preview}
          docId={docId}
          pictures={pictures}
          cards={cards}
          onBack={() => versions.select(null)}
          onOpenAsNew={openAsNew}
        />
      ),
  };
}

function WhiteboardVersionPreview({
  preview,
  docId,
  pictures,
  cards,
  onBack,
  onOpenAsNew,
}: {
  preview: DocVersionPreview;
  docId: string;
  pictures: BoardPictureHost;
  cards: BoardCardHost;
  onBack: () => void;
  onOpenAsNew: (versionId: string) => Promise<string | null>;
}) {
  useEscapeToGoBack(onBack);
  const canvas = useBoardCanvas();
  return (
    <VersionPreviewFrame
      preview={preview}
      kind="whiteboard"
      onBack={onBack}
      onOpenAsNew={onOpenAsNew}
    >
      {(ready) =>
        canvas === null || canvas === "failed" ? null : (
          <canvas.WhiteboardVersionCanvas
            key={ready.versionId}
            ydoc={ready.ydoc}
            docId={docId}
            pictures={pictures}
            cards={cards}
          />
        )
      }
    </VersionPreviewFrame>
  );
}
