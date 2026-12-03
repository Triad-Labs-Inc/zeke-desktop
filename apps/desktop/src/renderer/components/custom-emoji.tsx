import { customEmojiNameOfReaction } from "@zeke/shared/customEmojiNames";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  type ShownCustomEmoji,
  unknownCustomEmojiTip,
  useCustomEmojiSet,
} from "../lib/customEmoji.ts";
import { useReducedMotion } from "../lib/useReducedMotion.ts";
import { cn } from "../lib/utils.ts";

/**
 * Custom emoji where the window draws them: a `:name:` in a message's
 * text ({@link CustomEmojiInText}), a reaction's face ({@link ReactionFace})
 * and the picker's cells ({@link CustomEmojiImage}). Each is a leaf that
 * reads the workspace's emoji from `CustomEmojiContext`, so a change of
 * the list renders these leaves and never a row (rows stay memoised plain
 * values: `test/messageListMemo.test.tsx`).
 *
 * A name the workspace has shows its image at the text's height; a name
 * it does not have shows as itself in a quiet mono chip whose tooltip
 * says why; and before the list's first answer, as typed. An animated
 * emoji moves in messages; it stands still where `still` says so (the
 * picker, until pointed at) and everywhere while the system asks to
 * reduce motion: its first frame, drawn once onto a canvas
 * ({@link StillImage}), since an `<img>` of a GIF cannot be paused.
 */

/** The muted chip of a `:name:` the workspace has no emoji for. */
export function UnknownCustomEmoji({ name, className }: { name: string; className?: string }) {
  return (
    <span
      data-custom-emoji-unknown=""
      title={unknownCustomEmojiTip}
      className={cn(
        "rounded-sm bg-muted px-1 py-px font-mono text-[0.85em] text-muted-foreground",
        className,
      )}
    >
      :{name}:
    </span>
  );
}

/**
 * Starts `load` once `element` comes near the screen, as `loading="lazy"`
 * does for an `<img>`: at once where the page cannot watch
 * (`IntersectionObserver` missing). Answers the clean-up.
 */
const whenNearScreen = (element: Element, load: () => void) => {
  if (typeof IntersectionObserver !== "function") {
    load();
    return () => {};
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    },
    { rootMargin: "200px" },
  );
  observer.observe(element);
  return () => observer.disconnect();
};

/**
 * The first frame of an animated emoji, drawn once onto a canvas. Its
 * bitmap is the image's own size, made square (the boxes an emoji is
 * drawn in are square) with the picture fitted in it, and the box's CSS
 * scales it: so nothing is measured from the layout, which is 0 while
 * the page is hidden (Settings over the workspace, `isLaidOut`), and a
 * change of the screen's pixel ratio needs no redraw, the bitmap being
 * the most detail the image has (at most 512 pixels a side). It loads
 * once near the screen; an image that does not load shows the name.
 */
function StillImage({
  emoji,
  className,
  onFailed,
}: {
  emoji: ShownCustomEmoji;
  className?: string;
  onFailed: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (target === null) {
      return () => {};
    }
    const image = new Image();
    let active = true;
    const draw = () => {
      const side = Math.max(1, image.naturalWidth, image.naturalHeight);
      target.width = side;
      target.height = side;
      const context = target.getContext("2d");
      if (!active || context === null) {
        return;
      }
      context.drawImage(
        image,
        (side - image.naturalWidth) / 2,
        (side - image.naturalHeight) / 2,
        image.naturalWidth,
        image.naturalHeight,
      );
    };
    const failed = () => {
      if (active) onFailed();
    };
    image.addEventListener("load", draw);
    image.addEventListener("error", failed);
    const stopWatching = whenNearScreen(target, () => {
      image.src = emoji.url;
    });
    return () => {
      active = false;
      stopWatching();
      image.removeEventListener("load", draw);
      image.removeEventListener("error", failed);
    };
  }, [emoji.url, onFailed]);
  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={`:${emoji.name}:`}
      data-custom-emoji={emoji.name}
      data-still=""
      className={className}
    />
  );
}

interface CustomEmojiImageProps {
  emoji: ShownCustomEmoji;
  /** Still even when the system lets things move: the picker until pointed at, Settings' list. */
  still?: boolean;
  className?: string;
  /** The tooltip, where the image is not inside a control that names it. */
  title?: string;
}

/**
 * One custom emoji's image, in a box `className` sizes: still while
 * `still` says so or the system reduces motion, when it moves. Loaded
 * once near the screen (`loading="lazy"`), so a list of hundreds asks
 * for the ones shown; an image that does not load shows the name.
 * Keyed by the image's address, so another emoji starts afresh.
 */
export function CustomEmojiImage(props: CustomEmojiImageProps) {
  return <OneCustomEmojiImage key={props.emoji.url} {...props} />;
}

function OneCustomEmojiImage({ emoji, still = false, className, title }: CustomEmojiImageProps) {
  const reduced = useReducedMotion();
  const [failed, setFailed] = useState(false);
  const fail = useCallback(() => setFailed(true), []);
  const box = cn("inline-block object-contain", className);
  if (failed) {
    return <UnknownCustomEmoji name={emoji.name} />;
  }
  if (emoji.animated && (still || reduced)) {
    return <StillImage emoji={emoji} className={box} onFailed={fail} />;
  }
  return (
    <img
      src={emoji.url}
      alt={`:${emoji.name}:`}
      title={title}
      loading="lazy"
      draggable={false}
      data-custom-emoji={emoji.name}
      onError={fail}
      className={box}
    />
  );
}

/** The size of a custom emoji in a line of text: the line's own height, as an emoji character. */
const inTextClass = "-my-0.5 h-[1.375em] w-[1.375em] align-[-0.3em]";

/**
 * A `:name:` in a message's text: the workspace's emoji, the quiet chip
 * of a name it does not have, or the name as typed before the list is
 * known. Memoised by its name.
 */
export const CustomEmojiInText = memo(function CustomEmojiInText({ name }: { name: string }) {
  const set = useCustomEmojiSet();
  const emoji = set.byName.get(name);
  if (emoji !== undefined) {
    return <CustomEmojiImage emoji={emoji} className={inTextClass} title={`:${name}:`} />;
  }
  return set.known ? <UnknownCustomEmoji name={name} /> : <>{`:${name}:`}</>;
});

/**
 * A reaction's face: a Unicode emoji as itself; a custom one (`:name:`)
 * as its image, or its quiet chip (without a tooltip of its own: the
 * pill's tooltip says who reacted, and the name), or as typed before the
 * list is known.
 */
export const ReactionFace = memo(function ReactionFace({
  emoji,
  size = "pill",
}: {
  emoji: string;
  size?: "pill" | "tip";
}) {
  const set = useCustomEmojiSet();
  const name = customEmojiNameOfReaction(emoji);
  if (name === null) {
    return <>{emoji}</>;
  }
  const custom = set.byName.get(name);
  if (custom !== undefined) {
    return (
      <CustomEmojiImage
        emoji={custom}
        className={size === "pill" ? "size-4 align-[-0.2em]" : "size-[18px] align-middle"}
      />
    );
  }
  return set.known ? (
    <span
      data-custom-emoji-unknown=""
      className="rounded-sm font-mono text-[0.85em] text-muted-foreground"
    >
      {emoji}
    </span>
  ) : (
    <>{emoji}</>
  );
});

/**
 * Under the people in a pill's tooltip, for a custom reaction: its name,
 * since an image has no name a reader already knows; or, when the
 * workspace has no emoji of that name (the face shows the name), that it
 * has none. Nothing for a Unicode emoji.
 */
export function CustomReactionName({ emoji }: { emoji: string }) {
  const set = useCustomEmojiSet();
  const name = customEmojiNameOfReaction(emoji);
  if (name === null) {
    return null;
  }
  return set.known && !set.byName.has(name) ? (
    <span className="block text-background/70">{unknownCustomEmojiTip}</span>
  ) : (
    <span className="block font-mono text-background/70">{emoji}</span>
  );
}
