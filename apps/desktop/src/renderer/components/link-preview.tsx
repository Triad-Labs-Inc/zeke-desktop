import type { LinkPreviewChangeView } from "@zeke/shared";
import { linkPreviewPictureUrl } from "@zeke/shared/linkPreviewPictures";
import { ImageOffIcon, XIcon } from "lucide-react";
import {
  type MouseEvent,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { avatarTint } from "../lib/avatarTint.ts";
import { initialOf } from "../lib/initials.ts";
import {
  hostCut,
  hostOf,
  type PreviewLayout,
  previewCardName,
  previewChangesByMessage,
  previewImageMaxHeight,
  previewLayoutOf,
  type ShownLinkPreview,
  showsImage,
  siteNameOf,
} from "../lib/linkPreviews.ts";
import { focusRowActions } from "../lib/messageBar.ts";
import { type MessagePlace, pictureAddress } from "../lib/messageFiles.ts";
import type { MessageActions } from "../lib/useMessages.ts";
import { MessagePlaceContext } from "../lib/useMessageFiles.ts";
import { cn } from "../lib/utils.ts";
import { SlackMark } from "./slack-mark.tsx";

/**
 * Link previews under a message: a card per preview the server read (at
 * most three), a still skeleton while it reads, and the author's ×
 * (Remove preview). The cards are drawn from the row's one string
 * (`linkPreviewsKey`) and their pictures come through the main process
 * (`zeke-file://link-preview/…`), so a row stays a memoised plain value:
 * only a card's own state (its picture failed, its Try again) lives in
 * the card.
 *
 * The whole card opens the link: an invisible button over the card
 * carries the card's name ("The Daily Ledger: Why more small teams…"),
 * and the card's other controls (× and an image's Try again) are its
 * siblings, above it, never nested in it. The × has no ui-sdk tooltip,
 * which would mount a part per card: its name is "Remove preview", and
 * a small tooltip of plain CSS shows its words on hover and keyboard
 * focus.
 */

/**
 * The calls a row's previews make, the same object for the list's life,
 * so a row's props stay equal. Each reads whether editing is blocked at
 * the moment of a press.
 */
export interface PreviewActions {
  /** The author's ×, or More › Remove previews: removes the previews of `urls`. */
  readonly onRemove: (messageId: string, urls: ReadonlyArray<string>) => Promise<unknown>;
  /** More › Show previews: brings back every preview the author removed. */
  readonly onShow: (messageId: string) => void;
  readonly onRetry: (messageId: string) => Promise<unknown>;
  readonly onDismiss: (messageId: string) => Promise<unknown>;
}

/** What a list hands its rows about link previews. */
export interface ListPreviewing {
  /** Whether the person may post here: only then may the author remove or show previews. */
  readonly canPost: boolean;
  /** The changes not answered yet or not done, each message's as one string (`previewChangesByMessage`). */
  readonly changes: ReadonlyMap<string, string>;
  readonly actions: PreviewActions;
}

/**
 * The list's {@link ListPreviewing}: its calls keep their identity, and
 * read whether editing is blocked at the moment of a press, so a
 * connection that drops or returns renders no row (the × hides through
 * the list's `data-reacting-blocked`, by CSS). The main process orders
 * the presses of a message: several links go as one call.
 */
export function useListPreviewing({
  canPost,
  blocked,
  changes,
  actions,
}: {
  canPost: boolean;
  blocked: string | null;
  changes: ReadonlyArray<LinkPreviewChangeView> | undefined;
  actions: Pick<
    MessageActions,
    | "removeLinkPreviews"
    | "showLinkPreviews"
    | "retryLinkPreviewChange"
    | "dismissLinkPreviewFailure"
  >;
}): ListPreviewing {
  const {
    removeLinkPreviews,
    showLinkPreviews,
    retryLinkPreviewChange,
    dismissLinkPreviewFailure,
  } = actions;
  const blockedNow = useRef(blocked);
  useLayoutEffect(() => {
    blockedNow.current = blocked;
  }, [blocked]);
  const previewActions = useMemo<PreviewActions>(
    () => ({
      onRemove: (messageId, urls) =>
        blockedNow.current === null ? removeLinkPreviews(messageId, urls) : Promise.resolve(),
      onShow: (messageId) => {
        if (blockedNow.current === null) {
          void showLinkPreviews(messageId);
        }
      },
      onRetry: retryLinkPreviewChange,
      onDismiss: dismissLinkPreviewFailure,
    }),
    [removeLinkPreviews, showLinkPreviews, retryLinkPreviewChange, dismissLinkPreviewFailure],
  );
  const changesByMessage = useMemo(() => previewChangesByMessage(changes), [changes]);
  return useMemo(
    () => ({ canPost, changes: changesByMessage, actions: previewActions }),
    [canPost, changesByMessage, previewActions],
  );
}

/**
 * A message's cards, 8 pixels under what comes above them and 8 apart,
 * as {@link previewLayoutOf} lays them out. `canRemove` gives each ready
 * card the author's × (hidden by CSS while the list's
 * `data-reacting-blocked` says editing is off).
 */
export function LinkPreviews({
  messageId,
  previews,
  canRemove,
  onRemove,
  onOpenLink,
}: {
  messageId: string;
  previews: ReadonlyArray<ShownLinkPreview>;
  canRemove: boolean;
  onRemove: PreviewActions["onRemove"];
  onOpenLink: (url: string) => void;
}) {
  const place = useContext(MessagePlaceContext);
  if (previews.length === 0) {
    return null;
  }
  const layout = previewLayoutOf(previews);
  return (
    <div data-link-previews="" className="flex flex-col gap-2 pt-2">
      {previews.map((preview) =>
        preview.state === "loading" ? (
          <LoadingCard key={preview.position} />
        ) : (
          <PreviewCard
            key={preview.position}
            messageId={messageId}
            preview={preview}
            layout={layout}
            place={place}
            canRemove={canRemove}
            onRemove={onRemove}
            onOpenLink={onOpenLink}
          />
        ),
      )}
    </div>
  );
}

const cardWidthClass = "w-full max-w-[440px]";

/** The card's shape, still, while the server reads the page: no spinner, nothing to read out. */
function LoadingCard() {
  return (
    <div
      data-link-preview-loading=""
      aria-hidden="true"
      className={cn(
        cardWidthClass,
        "flex flex-col gap-2.5 rounded-[10px] border bg-sidebar px-3.5 pt-3.5 pb-4",
      )}
    >
      <div className="flex items-center gap-2">
        <span className="size-4 rounded-[4px] bg-muted" />
        <span className="h-2.5 w-21 rounded-[5px] bg-muted" />
      </div>
      <span className="h-3 w-full max-w-60 rounded-[6px] bg-border" />
      <div className="flex flex-col gap-2">
        <span className="h-2.5 w-full max-w-98 rounded-[5px] bg-muted" />
        <span className="h-2.5 w-full max-w-75 rounded-[5px] bg-muted" />
      </div>
    </div>
  );
}

/** A picture's address for `preview` of `messageId`, or `null` outside a list. */
const pictureOf = (
  place: MessagePlace | null,
  messageId: string,
  preview: ShownLinkPreview,
  picture: "image" | "icon",
) =>
  place === null
    ? null
    : linkPreviewPictureUrl({
        accountId: place.accountId,
        workspaceId: place.workspaceId,
        channelId: place.channelId,
        messageId,
        position: preview.position,
        picture,
      });

/**
 * One ready card: the site's icon and name, the title and two lines of
 * description, and the page's image (large, at the card's width, or a
 * thumbnail at its side: {@link PreviewLayout}), then "Preview from
 * Slack" for Slack's own unfurl. On hover or keyboard focus it lifts one
 * step (its background and border) and the title underlines, with no
 * transition under reduced motion.
 */
function PreviewCard({
  messageId,
  preview,
  layout,
  place,
  canRemove,
  onRemove,
  onOpenLink,
}: {
  messageId: string;
  preview: ShownLinkPreview;
  layout: PreviewLayout;
  place: MessagePlace | null;
  canRemove: boolean;
  onRemove: PreviewActions["onRemove"];
  onOpenLink: (url: string) => void;
}) {
  const descriptionId = useId();
  const image = showsImage(preview);
  const thumbnail = image && layout === "thumbnail";
  const remove = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const row = event.currentTarget.closest("li");
    const card = event.currentTarget.closest("[data-link-preview]");
    // The next card's, else the previous card's, open button takes the
    // focus once this card is gone; else the row's actions.
    const cards = [...(row?.querySelectorAll("[data-link-preview]") ?? [])];
    const at = card === null ? -1 : cards.indexOf(card);
    const neighbour = cards[at + 1] ?? cards[at - 1];
    void onRemove(messageId, [preview.url]).then(() => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && active.isConnected) {
        return;
      }
      const next = neighbour?.querySelector<HTMLElement>("[data-card-open]");
      if (next?.isConnected === true) {
        next.focus();
      } else if (row?.isConnected === true) {
        focusRowActions(row, "More");
      }
    });
  };
  const slackFooter =
    preview.source === "slack" ? (
      <p className="flex items-center gap-1.5 pt-1 text-xs/4 text-muted-foreground">
        <SlackMark className="size-[13px] text-slack-mark" />
        Preview from Slack
      </p>
    ) : null;
  const text = (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <SiteRow messageId={messageId} preview={preview} place={place} />
      {preview.title === undefined ? null : (
        <p
          aria-hidden="true"
          className="line-clamp-2 text-[15px]/[22px] font-semibold wrap-anywhere text-foreground decoration-1 group-hover/card:underline group-has-[[data-card-open]:focus-visible]/card:underline"
        >
          {preview.title}
        </p>
      )}
      {preview.description === undefined ? null : (
        // Read as the open button's description, not a second time here.
        <p
          id={descriptionId}
          aria-hidden="true"
          className="line-clamp-2 text-sm/5 wrap-anywhere text-muted-foreground"
        >
          {preview.description}
        </p>
      )}
      {thumbnail ? slackFooter : null}
    </div>
  );
  return (
    <div
      data-link-preview=""
      data-layout={image ? layout : "compact"}
      className={cn(
        cardWidthClass,
        "group/card relative isolate rounded-[10px] border bg-sidebar",
        "hover:border-border-strong hover:bg-background motion-safe:transition-colors",
        "has-[[data-card-open]:focus-visible]:border-border-strong has-[[data-card-open]:focus-visible]:bg-background has-[[data-card-open]:focus-visible]:outline-2 has-[[data-card-open]:focus-visible]:outline-offset-2 has-[[data-card-open]:focus-visible]:outline-ring",
        thumbnail ? "py-3 pr-3 pl-3.5" : "px-3.5 pt-3 pb-3.5",
      )}
    >
      <button
        type="button"
        data-card-open=""
        aria-label={previewCardName(preview)}
        aria-describedby={preview.description === undefined ? undefined : descriptionId}
        onClick={() => onOpenLink(preview.url)}
        className="absolute inset-0 z-0 rounded-[10px] outline-none"
      />
      {/* Above the button for the eye, not for the pointer: a press anywhere opens the link. */}
      <div
        className={cn(
          "pointer-events-none relative flex min-w-0 flex-1 flex-col gap-1.5",
          thumbnail && "flex-row items-start gap-3.5",
        )}
      >
        {text}
        {image ? (
          <PreviewImage
            messageId={messageId}
            preview={preview}
            place={place}
            thumbnail={thumbnail}
          />
        ) : null}
        {thumbnail ? null : slackFooter}
      </div>
      {canRemove ? (
        <button
          type="button"
          aria-label="Remove preview"
          onClick={remove}
          className={cn(
            "group/remove absolute top-2 right-2 z-10 flex size-6 items-center justify-center rounded-md border border-border-strong bg-background text-foreground",
            "opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100 focus-visible:opacity-100",
            "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
            // Off while editing is (the list says so: no row renders for it).
            "[[data-reacting-blocked]_&]:hidden",
          )}
        >
          <XIcon aria-hidden="true" className="size-3" strokeWidth={2.5} />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-0 bottom-full mb-1.5 hidden w-max rounded-sm bg-foreground px-2 py-1 text-xs/4 text-background group-hover/remove:block group-focus-visible/remove:block"
          >
            Remove preview
          </span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * The site's icon (16 by 16) and name. With no icon, or one that does not
 * load, the site's initial on a tint chosen from its host, as a person's
 * avatar is.
 */
function SiteRow({
  messageId,
  preview,
  place,
}: {
  messageId: string;
  preview: ShownLinkPreview;
  place: MessagePlace | null;
}) {
  const [iconFailed, setIconFailed] = useState(false);
  const name = siteNameOf(preview);
  const host = hostOf(preview.url);
  const icon = preview.hasIcon && !iconFailed ? pictureOf(place, messageId, preview, "icon") : null;
  return (
    <div aria-hidden="true" className="flex min-w-0 items-center gap-2 pr-6">
      {icon === null ? (
        <span
          data-site-initial=""
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-[4px] font-display text-[10px] leading-none font-extrabold text-foreground",
            avatarTint(host),
          )}
        >
          {initialOf(name ?? host)}
        </span>
      ) : (
        <img
          src={icon}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setIconFailed(true)}
          className="size-4 shrink-0 rounded-[4px] object-cover"
        />
      )}
      {/* The host is always shown, and its end always: a page can call
          itself anything, and only the end of its host says whose it is.
          The site name gives way first (it shrinks far faster); a long
          host is cut at its start, by characters (`hostCut`) and, in a
          card narrower still, by the CSS ellipsis on its left (`rtl`
          around an LTR `<bdi>`), so its end is never covered or cut. */}
      <span data-site-label="" className="flex min-w-0 items-baseline gap-1 text-[13px]/[18px]">
        {name === undefined ? null : (
          <>
            <span
              data-site-name=""
              className="min-w-0 shrink-[999] truncate font-medium text-muted-foreground"
            >
              {name}
            </span>
            <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">
              ·
            </span>
          </>
        )}
        <span
          data-site-host=""
          className={cn(
            "min-w-0 overflow-hidden text-left text-ellipsis whitespace-nowrap [direction:rtl]",
            name === undefined ? "font-medium text-muted-foreground" : "text-muted-foreground/80",
          )}
        >
          <bdi dir="ltr">{hostCut(host)}</bdi>
        </span>
      </span>
    </div>
  );
}

/**
 * The page's image: at the card's width (its page's shape, 16:9 when it
 * says none, at most 224 high) or an 80-pixel thumbnail. The box is
 * reserved before the picture loads. A picture that fails keeps its box,
 * with a quiet mark and Try again, which asks under a new address.
 */
function PreviewImage({
  messageId,
  preview,
  place,
  thumbnail,
}: {
  messageId: string;
  preview: ShownLinkPreview;
  place: MessagePlace | null;
  thumbnail: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const base = pictureOf(place, messageId, preview, "image");
  const { imageWidth, imageHeight } = preview;
  const style = thumbnail
    ? undefined
    : {
        aspectRatio:
          imageWidth !== undefined && imageHeight !== undefined
            ? `${imageWidth} / ${imageHeight}`
            : "16 / 9",
        maxHeight: previewImageMaxHeight,
      };
  const tryAgain = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setFailed(false);
    setAttempt((current) => current + 1);
  };
  return (
    <div
      data-preview-image=""
      style={style}
      className={cn(
        "relative shrink-0 overflow-hidden rounded-lg bg-muted",
        thumbnail ? "size-20" : "mt-1 w-full",
      )}
    >
      {failed || base === null ? (
        <div className="flex size-full flex-col items-center justify-center gap-2 px-2 text-[13px]/[18px] text-muted-foreground">
          <ImageOffIcon aria-hidden="true" className={cn(thumbnail ? "hidden" : "size-5")} />
          {thumbnail ? (
            <button
              type="button"
              aria-label="Try again"
              onClick={tryAgain}
              className="pointer-events-auto flex size-8 items-center justify-center rounded-md hover:bg-background focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ImageOffIcon aria-hidden="true" className="size-5" />
            </button>
          ) : (
            <span className="flex flex-wrap items-baseline justify-center gap-x-1.5">
              <span>Image didn't load.</span>
              <button
                type="button"
                onClick={tryAgain}
                className="pointer-events-auto font-medium text-foreground underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
              >
                Try again
              </button>
            </span>
          )}
        </div>
      ) : (
        <img
          src={pictureAddress(base, attempt > 0, attempt)}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      )}
    </div>
  );
}
