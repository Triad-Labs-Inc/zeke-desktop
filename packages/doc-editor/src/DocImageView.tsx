import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { DocImage } from "@zeke/doc-format";
import {
  clampDocImageWidthPercent,
  docImageAltMaxLength,
  docImageCaptionMaxLength,
  docImageWidthPercentMax,
  docImageWidthPercentMin,
  normalizeDocImageAlt,
  normalizeDocImageCaption,
  type DocImageAlignment,
} from "@zeke/shared/docImageRules";
import { truncateDocCommentQuote } from "@zeke/shared/docRules";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  AlignCenterIcon,
  AlignLeftIcon,
  AlignRightIcon,
  CaptionIcon,
  CommentIcon,
  DownloadIcon,
  ExpandIcon,
  ImageIcon,
  MoreIcon,
} from "./icons.tsx";
import { discardSources, pickImages, type UploadEntry } from "./imageUploads.ts";
import {
  deleteNodeAt,
  duplicateNodeAt,
  imageInfoOf,
  normalizeImagePatch,
  readDocImage,
  setNodeAttrsAt,
} from "./mediaCommands.ts";
import { useDocMedia, useImageSrc } from "./mediaContext.ts";
import type { DocImageEditableAttrs } from "./mediaTypes.ts";
import { mediaControlAttr as controlAttr, stopNodeViewEvent } from "./nodeViewEvents.ts";
import { UploadProgress } from "./UploadCards.tsx";

/**
 * An image block in the body, from boards b20IB and b212F: the picture at
 * its width and alignment, a muted caption under it, and, for whoever may
 * act on it, a dark floating toolbar and pill handles to resize it. A
 * viewer gets only what changes nothing (full screen, download, copy).
 *
 * Its controls carry `data-media-control` (see `stopNodeViewEvent`).
 */

const alignments: ReadonlyArray<{
  readonly align: DocImageAlignment;
  readonly label: string;
  readonly icon: ReactNode;
}> = [
  { align: "left", label: "Align left", icon: <AlignLeftIcon /> },
  { align: "center", label: "Align center", icon: <AlignCenterIcon /> },
  { align: "right", label: "Align right", icon: <AlignRightIcon /> },
];

interface MenuItem {
  readonly label: string;
  readonly run: () => void;
  /** The menu stays open: the item opens a panel in its place. */
  readonly keepsOpen?: boolean;
  readonly danger?: boolean;
}

/** `src` with a fresh query for Retry, so a cached failure is not served again. */
const retrySrc = (src: string, attempt: number) =>
  attempt === 0 || /^(?:data|blob):/i.test(src)
    ? src
    : `${src}${src.includes("?") ? "&" : "?"}attempt=${attempt + 1}`;

const openCommentLabel = (count: number) =>
  count === 1 ? "1 open comment" : `${count} open comments`;

type Panel = "none" | "menu" | "alt";

export function DocImageView({ node, editor, getPos, selected }: ReactNodeViewProps) {
  const media = useDocMedia();
  const { blockId, imageId, width, height, widthPercent, align, caption, alt } = readDocImage(node);

  const editing = media.mode === "edit";
  const toolbar = media.showImageToolbar;
  const adapter = media.imageAdapter;
  const canUpload = editing && adapter?.uploadImage !== undefined && media.uploads !== null;
  const openIds =
    (blockId === null || !media.showComments ? undefined : media.openBlockComments.get(blockId)) ??
    [];
  const commentActive =
    media.showComments &&
    blockId !== null &&
    ((media.activeCommentId !== null && openIds.includes(media.activeCommentId)) ||
      media.draftCommentBlockId === blockId);
  const info = imageInfoOf(node, openIds.length);

  const src = useImageSrc(adapter, imageId);
  const [attempt, setAttempt] = useState(0);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const shownSrc = src === null ? null : retrySrc(src, attempt);
  const imgKey = shownSrc === null ? null : `${shownSrc}#${attempt}`;
  const loadFailed = imgKey !== null && failedKey === imgKey;

  const [panel, setPanel] = useState<Panel>("none");
  const [captionOpen, setCaptionOpen] = useState(false);
  const [dragPercent, setDragPercent] = useState<number | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  const replacement = useSyncExternalStore(
    media.uploads?.subscribe ?? noSubscribe,
    () => replacementOf(media.uploads?.getEntries(), blockId),
    () => null,
  );

  // Closes the overflow menu on a press anywhere else. The alt text field
  // closes itself on blur, saving what was typed.
  useEffect(() => {
    if (panel !== "menu") return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && toolbarRef.current?.contains(event.target)) return;
      setPanel("none");
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [panel]);

  const position = () => {
    const pos = getPos();
    return typeof pos === "number" ? pos : null;
  };

  const setAttrs = (patch: Partial<DocImageEditableAttrs>) => {
    const pos = position();
    if (pos !== null) setNodeAttrsAt(editor, pos, "docImage", normalizeImagePatch(patch));
  };

  const removeImage = () => {
    const pos = position();
    if (pos !== null) deleteNodeAt(editor, pos);
  };

  const duplicateImage = () => {
    const pos = position();
    if (pos !== null) duplicateNodeAt(editor, pos);
  };

  const replaceImage = async () => {
    if (blockId === null || media.uploads === null) return;
    const [file, ...extra] = await pickImages(adapter, { multiple: false });
    discardSources(extra);
    if (file === undefined) return;
    if (!media.uploads.canUpload()) {
      discardSources([file]);
      return;
    }
    media.uploads.replace(blockId, file);
  };

  const startResize = (side: "left" | "right") => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const row = rowRef.current;
    const frame = frameRef.current;
    if (row === null || frame === null) return;
    const available = row.getBoundingClientRect().width;
    const startWidth = frame.getBoundingClientRect().width;
    if (available <= 0) return;
    event.preventDefault();
    endDrag.current?.();
    // Captured, so releasing outside the window still ends the drag. jsdom has no capture.
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    handle.setPointerCapture?.(pointerId);
    const startX = event.clientX;
    // A centred image grows on both sides, so it widens by twice the pointer's move.
    const factor = (side === "right" ? 1 : -1) * (align === "center" ? 2 : 1);
    let latest: number | null = null;
    const move = (moved: PointerEvent) => {
      const percent = ((startWidth + (moved.clientX - startX) * factor) / available) * 100;
      latest = Math.min(docImageWidthPercentMax, Math.max(docImageWidthPercentMin, percent));
      setDragPercent(latest);
    };
    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      handle.removeEventListener("lostpointercapture", onUp);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      endDrag.current = null;
      setDragPercent(null);
      if (commit && latest !== null) setAttrs({ widthPercent: clampDocImageWidthPercent(latest) });
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    handle.addEventListener("lostpointercapture", onUp);
    endDrag.current = () => finish(false);
  };

  const shownPercent = dragPercent ?? widthPercent;
  const frameStyle: CSSProperties =
    shownPercent !== null
      ? { width: `${shownPercent}%` }
      : width !== null
        ? { width: `${width}px`, maxWidth: "100%" }
        : { width: "100%" };
  const mediaStyle: CSSProperties | undefined =
    width !== null && height !== null && (shownSrc === null || loadFailed)
      ? { aspectRatio: `${width} / ${height}` }
      : undefined;

  const commentAction =
    media.showComments && media.onRequestBlockComment !== undefined && blockId !== null
      ? media.onRequestBlockComment
      : undefined;
  const menuItems: ReadonlyArray<MenuItem> = [
    ...(info !== null && adapter?.onCopyImage !== undefined
      ? [{ label: "Copy image", run: () => adapter.onCopyImage?.(info) }]
      : []),
    ...(canUpload && blockId !== null
      ? [{ label: "Replace image", run: () => void replaceImage() }]
      : []),
    ...(editing ? [{ label: "Alt text", run: () => setPanel("alt"), keepsOpen: true }] : []),
    ...(editing && widthPercent !== null
      ? [{ label: "Reset size", run: () => setAttrs({ widthPercent: null }) }]
      : []),
    ...(editing ? [{ label: "Duplicate", run: duplicateImage }] : []),
    ...(editing ? [{ label: "Delete", run: removeImage, danger: true }] : []),
  ];
  const hasToolbar =
    toolbar &&
    (commentAction !== undefined ||
      editing ||
      (info !== null &&
        (adapter?.onOpenLightbox !== undefined || adapter?.onDownloadImage !== undefined)) ||
      menuItems.length > 0);

  const onTap = () => {
    if (!toolbar && info !== null) adapter?.onTapImage?.(info);
  };

  const showCaptionInput = editing && toolbar && (caption !== "" || captionOpen);

  return (
    <NodeViewWrapper
      className="zeke-doc-image"
      data-block-id={blockId ?? undefined}
      data-align={align}
      data-selected={selected ? "" : undefined}
      data-open={panel === "none" ? undefined : ""}
      data-comment={commentActive ? "active" : undefined}
    >
      <figure className="zeke-doc-image__figure">
        <div ref={rowRef} className="zeke-doc-image__row">
          <div ref={frameRef} className="zeke-doc-image__frame" style={frameStyle}>
            <div className="zeke-doc-image__media" style={mediaStyle} onClick={onTap}>
              {shownSrc === null ? (
                <div className="zeke-doc-image__loading" aria-label="Loading image" />
              ) : loadFailed ? (
                <div className="zeke-doc-image__failed" {...controlAttr}>
                  <ImageIcon />
                  <span>This image didn’t load.</span>
                  <button
                    type="button"
                    className="zeke-doc-image__text-button"
                    onClick={() => {
                      setFailedKey(null);
                      setAttempt((count) => count + 1);
                    }}
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <img
                  key={imgKey}
                  className="zeke-doc-image__img"
                  src={shownSrc}
                  alt={alt || caption}
                  draggable={false}
                  onError={() => setFailedKey(imgKey)}
                />
              )}
              {replacement === null ? null : (
                <div className="zeke-doc-image__replacing" {...controlAttr}>
                  <UploadProgress
                    entry={replacement}
                    uploads={media.uploads}
                    label="Replacing image"
                  />
                </div>
              )}
            </div>
            {openIds.length > 0 && openIds[0] !== undefined ? (
              <button
                type="button"
                className="zeke-doc-image__badge"
                aria-label={openCommentLabel(openIds.length)}
                {...controlAttr}
                onClick={() => {
                  const first = openIds[0];
                  if (first !== undefined) media.onSelectComment?.(first);
                }}
              >
                <CommentIcon />
                {openIds.length}
              </button>
            ) : null}
            {hasToolbar ? (
              <div
                ref={toolbarRef}
                className="zeke-doc-image__toolbar"
                role="toolbar"
                aria-label="Image"
                {...controlAttr}
              >
                {commentAction === undefined || blockId === null ? null : (
                  <ToolbarButton
                    label="Comment"
                    onPress={() =>
                      commentAction({
                        blockId,
                        quote: truncateDocCommentQuote(caption || alt || "Image"),
                      })
                    }
                  >
                    <CommentIcon />
                  </ToolbarButton>
                )}
                {editing
                  ? alignments.map((option) => (
                      <ToolbarButton
                        key={option.align}
                        label={option.label}
                        pressed={align === option.align}
                        onPress={() => setAttrs({ align: option.align })}
                      >
                        {option.icon}
                      </ToolbarButton>
                    ))
                  : null}
                {editing ? (
                  <ToolbarButton
                    label="Caption"
                    pressed={showCaptionInput}
                    onPress={() => setCaptionOpen(true)}
                  >
                    <CaptionIcon />
                  </ToolbarButton>
                ) : null}
                {info !== null && adapter?.onOpenLightbox !== undefined ? (
                  <ToolbarButton label="Full screen" onPress={() => adapter.onOpenLightbox?.(info)}>
                    <ExpandIcon />
                  </ToolbarButton>
                ) : null}
                {info !== null && adapter?.onDownloadImage !== undefined ? (
                  <ToolbarButton label="Download" onPress={() => adapter.onDownloadImage?.(info)}>
                    <DownloadIcon />
                  </ToolbarButton>
                ) : null}
                {menuItems.length === 0 ? null : (
                  <div className="zeke-doc-image__more">
                    <ToolbarButton
                      label="More actions"
                      expanded={panel === "menu"}
                      onPress={() => setPanel(panel === "menu" ? "none" : "menu")}
                    >
                      <MoreIcon />
                    </ToolbarButton>
                    {panel === "menu" ? (
                      <div
                        className="zeke-doc-menu zeke-doc-image__menu"
                        role="menu"
                        aria-label="More image actions"
                        onKeyDown={(event) => {
                          if (event.key === "Escape") setPanel("none");
                        }}
                      >
                        {menuItems.map((item) => (
                          <button
                            key={item.label}
                            type="button"
                            role="menuitem"
                            className="zeke-doc-menu__item"
                            data-danger={item.danger === true ? "" : undefined}
                            onClick={() => {
                              if (item.keepsOpen !== true) setPanel("none");
                              item.run();
                            }}
                          >
                            <span className="zeke-doc-menu__label">{item.label}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {panel === "alt" ? (
                      <AltTextForm
                        alt={alt}
                        onDone={(next) => {
                          setPanel("none");
                          if (next !== null) setAttrs({ alt: next });
                        }}
                      />
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}
            {editing && toolbar ? (
              <>
                <div
                  className="zeke-doc-image__handle"
                  data-side="left"
                  aria-hidden="true"
                  {...controlAttr}
                  onPointerDown={startResize("left")}
                />
                <div
                  className="zeke-doc-image__handle"
                  data-side="right"
                  aria-hidden="true"
                  {...controlAttr}
                  onPointerDown={startResize("right")}
                />
              </>
            ) : null}
          </div>
        </div>
        {showCaptionInput ? (
          <CaptionInput
            caption={caption}
            autoFocus={captionOpen && caption === ""}
            onDone={(next) => {
              setCaptionOpen(false);
              if (next !== null && next !== caption) setAttrs({ caption: next });
            }}
          />
        ) : caption !== "" ? (
          <figcaption className="zeke-doc-image__caption">{caption}</figcaption>
        ) : null}
      </figure>
    </NodeViewWrapper>
  );
}

const noSubscribe = () => () => {};

const replacementOf = (
  entries: ReadonlyArray<UploadEntry> | undefined,
  blockId: string | null,
): UploadEntry | null =>
  blockId === null
    ? null
    : (entries?.find(
        (entry) => entry.target.kind === "replace" && entry.target.blockId === blockId,
      ) ?? null);

function ToolbarButton({
  label,
  pressed,
  expanded,
  onPress,
  children,
}: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly expanded?: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="zeke-doc-image__tool"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      onClick={onPress}
    >
      {children}
    </button>
  );
}

/** Keys typed in a field stay in the field: Enter commits, Escape cancels. */
const onFieldKey = (
  event: KeyboardEvent<HTMLInputElement>,
  onCommit: () => void,
  onCancel: () => void,
) => {
  event.stopPropagation();
  if (event.nativeEvent.isComposing) return;
  if (event.key === "Enter") {
    event.preventDefault();
    onCommit();
  } else if (event.key === "Escape") {
    event.preventDefault();
    onCancel();
  }
};

/**
 * The caption under an image while editing: a quiet field that commits on
 * blur or Enter and drops the typing on Escape. `onDone(null)` cancels.
 */
function CaptionInput({
  caption,
  autoFocus,
  onDone,
}: {
  readonly caption: string;
  readonly autoFocus: boolean;
  readonly onDone: (caption: string | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const commit = () => {
    const value = draft;
    setDraft(null);
    if (cancelled.current) {
      cancelled.current = false;
      onDone(null);
      return;
    }
    onDone(value === null ? null : normalizeDocImageCaption(value));
  };
  const blur = () => input.current?.blur();
  const cancel = () => {
    cancelled.current = true;
    input.current?.blur();
  };
  return (
    <input
      ref={input}
      className="zeke-doc-image__caption zeke-doc-image__caption-input"
      type="text"
      aria-label="Caption"
      placeholder="Add a caption"
      maxLength={docImageCaptionMaxLength}
      autoFocus={autoFocus}
      value={draft ?? caption}
      {...controlAttr}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => onFieldKey(event, blur, cancel)}
    />
  );
}

/** The alternative text popover: what a screen reader says for the image. */
function AltTextForm({
  alt,
  onDone,
}: {
  readonly alt: string;
  readonly onDone: (alt: string | null) => void;
}) {
  const [value, setValue] = useState(alt);
  const done = useRef(false);
  const finish = (next: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(next === null ? null : normalizeDocImageAlt(next));
  };
  return (
    <div className="zeke-doc-menu zeke-doc-image__alt">
      <label className="zeke-doc-image__alt-label">
        Alt text
        <input
          className="zeke-doc-link__input zeke-doc-image__alt-input"
          type="text"
          autoFocus
          maxLength={docImageAltMaxLength}
          placeholder="Describe the image for people who can’t see it"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => finish(value)}
          onKeyDown={(event) =>
            onFieldKey(
              event,
              () => finish(value),
              () => finish(null),
            )
          }
        />
      </label>
    </div>
  );
}

/** `DocImage` drawn by {@link DocImageView}; the schema stays `@zeke/doc-format`'s. */
export const DocImageWithView = DocImage.extend({
  addNodeView() {
    return ReactNodeViewRenderer(DocImageView, { stopEvent: stopNodeViewEvent });
  },
});
