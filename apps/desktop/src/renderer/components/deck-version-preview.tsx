import { docImageUrl, type DocImagePlace } from "@zeke/shared/docImageRules";
import {
  collectReferencedSlideAssetIds,
  type StudioSlideResolvedAsset,
} from "@zeke/shared/studioSlides";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type * as Y from "yjs";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { SpaceDeck } from "../lib/spaceDeck.ts";
import { spaceDeckReadOnly } from "../lib/spaceDeck.ts";
import { makeSpaceSlidesSession, type SpaceSlidesSession } from "../lib/spaceSlidesSession.ts";
import type { SlidesOutput, SlidesOutputSnapshot } from "../lib/slidesOutput.ts";
import type { DocVersionPreview } from "../lib/useDocVersions.ts";
import { useSpaceDeck } from "../lib/useSpaceDeck.ts";
import { VersionPreviewFrame } from "./doc-history-panel.tsx";
import { StudioSlidesEditor } from "./studio/studio-slides-editor.tsx";

/**
 * A deck's selected version in place of its slides (B15): the History's
 * strip (Back to current, Open as a new deck), then the same Slides
 * editor, read-only with its toolbar dimmed (zoom still works), over the
 * version's own `Y.Doc` (`useDocVersions`), never the open deck's:
 * nothing syncs it and nothing is written to it. Its pictures are the
 * deck's doc images, which a copy of the version takes along. Escape
 * goes back to the current deck, as Back to current does.
 */
export function DeckVersionPreview({
  preview,
  place,
  onBack,
  onOpenAsNewDeck,
}: {
  preview: DocVersionPreview;
  /** The open deck: the version's pictures are its doc images. */
  place: Omit<DocImagePlace, "imageId">;
  onBack: () => void;
  /** Makes the new private deck and opens it; answers why not, or `null`. */
  onOpenAsNewDeck: (versionId: string) => Promise<string | null>;
}) {
  useEscapeToGoBack(onBack);
  return (
    <VersionPreviewFrame
      preview={preview}
      kind="slides"
      onBack={onBack}
      onOpenAsNew={onOpenAsNewDeck}
    >
      {(ready) => (
        <DeckVersionSlides
          key={ready.versionId}
          ydoc={ready.ydoc}
          place={place}
          title={docTitleOf(ready.version.title)}
        />
      )}
    </VersionPreviewFrame>
  );
}

/**
 * Escape anywhere in the window but a field, a menu or a dialog (which
 * have Escape of their own) goes back to the current deck.
 */
function useEscapeToGoBack(onBack: () => void) {
  const goBack = useEffectEvent(onBack);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          target.closest(escapeOwners) !== null)
      ) {
        return;
      }
      if (document.querySelector(escapeOwners) !== null) return;
      event.preventDefault();
      goBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

/** What closes on Escape itself: a menu, a dialog (a presentation is one), a list to pick from. */
const escapeOwners = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';

function DeckVersionSlides({
  ydoc,
  place,
  title,
}: {
  ydoc: Y.Doc;
  place: Omit<DocImagePlace, "imageId">;
  title: string;
}) {
  const spaceDeck = useSpaceDeck(ydoc);
  const session = useReadOnlySlidesSession(spaceDeck);
  return session === null ? null : <ReadOnlyDeck session={session} place={place} title={title} />;
}

const refuseUpload = () => Promise.resolve({ ok: false as const, message: spaceDeckReadOnly });
const never = () => false;

/** A session over the version's deck that refuses every edit, undo and picture. */
function useReadOnlySlidesSession(deck: SpaceDeck | null): SpaceSlidesSession | null {
  const [made, setMade] = useState<{
    readonly deck: SpaceDeck;
    readonly session: SpaceSlidesSession;
  } | null>(null);
  useLayoutEffect(() => {
    if (deck === null) {
      return undefined;
    }
    const session = makeSpaceSlidesSession({
      deck,
      canEdit: false,
      canEditNow: never,
      uploadImage: refuseUpload,
    });
    // oxlint-disable-next-line react/set-state-in-effect -- the session listens to `deck`: made here, destroyed by this layout effect's cleanup
    setMade({ deck, session });
    return () => {
      session.destroy();
      setMade((current) => (current?.session === session ? null : current));
    };
  }, [deck]);
  return deck !== null && made?.deck === deck ? made.session : null;
}

function ReadOnlyDeck({
  session,
  place,
  title,
}: {
  session: SpaceSlidesSession;
  place: Omit<DocImagePlace, "imageId">;
  title: string;
}) {
  const deck = useSyncExternalStore(session.subscribe, () => session.getSnapshot().deck);
  const pictureKey = [...collectReferencedSlideAssetIds(deck)].toSorted().join(" ");
  const resolvedAssets = useMemo(
    (): Readonly<Record<string, StudioSlideResolvedAsset>> =>
      Object.fromEntries(
        (pictureKey === "" ? [] : pictureKey.split(" ")).map((imageId) => [
          imageId,
          // Main's `zeke-file://` handler supplies the Content-Type.
          { dataUrl: docImageUrl({ ...place, imageId }), mimeType: "" },
        ]),
      ),
    [pictureKey, place],
  );
  if (deck.slides.length === 0) {
    return (
      <p className="px-6 pt-7 text-[13px]/5 text-muted-foreground">
        This version has nothing in it.
      </p>
    );
  }
  return (
    <div role="region" aria-label={`Version of ${title}`} className="flex min-h-0 flex-1 flex-col">
      <StudioSlidesEditor
        session={session}
        title={title}
        charts={noCharts}
        resolvedAssets={resolvedAssets}
        output={versionOutput}
        busy={false}
        hideHeader
        selectable={false}
        formatPanel={false}
        renderToolbar={(slot) => slot.dimmedToolbar}
      />
    </div>
  );
}

const noCharts: ReadonlyArray<never> = [];

const noPresenterView: SlidesOutputSnapshot = { presenterViewOffered: false };
const notFromAVersion = "An older version can't be presented or exported. Open it as a new deck.";

/** A version presents only in the window, and never exports: it opens as a new deck for that. */
const versionOutput: SlidesOutput = {
  getSnapshot: () => noPresenterView,
  subscribe: () => () => undefined,
  startPresenterView: () => Promise.resolve({ ok: false, message: notFromAVersion }),
  endPresenterView: () => undefined,
  onPresenterViewEnded: () => () => undefined,
  exportDeck: () => Promise.resolve({ ok: false, message: notFromAVersion }),
};
