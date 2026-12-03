import { customEmojiNameOfReaction } from "@zeke/shared/customEmojiNames";
import { memo, useEffect, useRef, useState } from "react";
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
 * The first frame of an animated emoji, drawn once onto a canvas of the
 * box's size. Until the image has loaded, the box stays empty.
 */
function StillImage({ emoji, className }: { emoji: ShownCustomEmoji; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const image = new Image();
    let active = true;
    const draw = () => {
      const target = canvas.current;
      if (!active || target === null) {
        return;
      }
      const box = target.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      target.width = Math.max(1, Math.round(box.width * scale));
      target.height = Math.max(1, Math.round(box.height * scale));
      const context = target.getContext("2d");
      if (context === null) {
        return;
      }
      // Fitted in the box, keeping its shape, as `object-contain` does.
      const fit = Math.min(target.width / image.naturalWidth, target.height / image.naturalHeight);
      const width = image.naturalWidth * fit;
      const height = image.naturalHeight * fit;
      context.drawImage(
        image,
        (target.width - width) / 2,
        (target.height - height) / 2,
        width,
        height,
      );
    };
    image.addEventListener("load", draw);
    image.src = emoji.url;
    return () => {
      active = false;
      image.removeEventListener("load", draw);
    };
  }, [emoji.url]);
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

/**
 * One custom emoji's image, in a box `className` sizes: still while
 * `still` says so or the system reduces motion, when it moves.
 */
export function CustomEmojiImage({
  emoji,
  still = false,
  className,
  title,
}: {
  emoji: ShownCustomEmoji;
  still?: boolean;
  className?: string;
  /** The tooltip, where the image is not inside a control that names it. */
  title?: string;
}) {
  const reduced = useReducedMotion();
  const [failed, setFailed] = useState(false);
  const box = cn("inline-block object-contain", className);
  if (failed) {
    return <UnknownCustomEmoji name={emoji.name} />;
  }
  if (emoji.animated && (still || reduced)) {
    return <StillImage emoji={emoji} className={box} />;
  }
  return (
    <img
      src={emoji.url}
      alt={`:${emoji.name}:`}
      title={title}
      draggable={false}
      data-custom-emoji={emoji.name}
      onError={() => setFailed(true)}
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
