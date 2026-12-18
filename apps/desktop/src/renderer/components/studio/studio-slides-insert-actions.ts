import { slidePasteStep } from "@zeke/shared/studioSlidesClipboard";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import { moveBox } from "@zeke/shared/studioSlidesGeometry";
import {
  type StudioSlideElement,
  studioSlideImageMimeTypes,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import {
  newStudioSlideImage,
  newStudioSlideLine,
  newStudioSlideShape,
  newStudioSlideTextBox,
} from "@zeke/shared/studioSlidesObjects";
import { newStudioSlideChart } from "@zeke/shared/studioSlidesCharts";
import { newStudioSlideTable } from "@zeke/shared/studioSlidesTables";
import { type ChangeEvent, type RefObject, useRef } from "react";
import type { SlidesSession } from "../../lib/slidesSession.ts";
import type { SlideInsert } from "./studio-slides-insert.tsx";

/** The picture types a slide takes, as the file picker offers them. */
export const slideImageAccept = studioSlideImageMimeTypes.join(",");

/** A picture's size when its own cannot be read, so it still lands in a sensible box. */
const fallbackPictureSize = { width: 640, height: 360 } as const;

const newElementId = (): string => `el-${crypto.randomUUID()}`;

/** The files among `files` that may be pictures; the session and Studio judge them. */
export const pictureFiles = (files: Iterable<File>): ReadonlyArray<File> =>
  [...files].filter((file) => file.type === "" || file.type.startsWith("image/"));

export interface SlideInsertActions {
  /** Puts a new object in the middle of the current slide, selected; a picture asks for a file. */
  readonly insert: (insert: SlideInsert) => void;
  /** Adds pictures from a drop or a paste to the current slide, as one undo step. */
  readonly insertPictures: (files: ReadonlyArray<File>) => Promise<void>;
  /** Asks for a picture to put in place of the image `elementId`, keeping its box. */
  readonly replacePicture: (elementId: string) => void;
  /** Props for the editor's hidden file input, which every picture choice goes through. */
  readonly fileInput: {
    readonly ref: RefObject<HTMLInputElement | null>;
    readonly onChange: (event: ChangeEvent<HTMLInputElement>) => void;
  };
}

/**
 * Inserting text boxes, shapes, lines, tables, charts and pictures. Each insert is one edit,
 * so one undo step; a picture is taken by the session first, then placed.
 */
export const useSlideInsertActions = ({
  session,
  slideId,
  theme,
  apply,
  choose,
  editText,
  editTable,
  onNotice,
}: {
  readonly session: SlidesSession;
  /** The slide inserts go on; undefined while there is none. */
  readonly slideId: string | undefined;
  readonly theme: StudioSlideTheme;
  readonly apply: (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;
  readonly choose: (ids: ReadonlyArray<string>) => void;
  /** Starts typing in a new text box. */
  readonly editText: (elementId: string) => void;
  /** Starts typing in a new table's first cell. */
  readonly editTable: (elementId: string) => void;
  readonly onNotice: (message: string) => void;
}): SlideInsertActions => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  // What the next chosen file is for: new pictures, or one image's replacement.
  const pickFor = useRef<{ readonly replace: string } | "insert">("insert");

  const add = (target: string, elements: ReadonlyArray<StudioSlideElement>) => {
    if (apply(elements.map((element) => ({ type: "add_element", slideId: target, element })))) {
      choose(elements.map((el) => el.id));
      return true;
    }
    return false;
  };

  /**
   * Takes each picture through the session, and says why the last refused
   * one was, to tell once the taken ones are placed.
   */
  const takePictures = async (files: ReadonlyArray<File>, purpose: "insert" | "replace") => {
    const taken: Array<{
      readonly assetId: string;
      readonly size: { readonly width: number; readonly height: number } | null;
    }> = [];
    let refusal: string | null = null;
    for (const file of files) {
      const answer = await session.addImage(file, {
        adds: purpose === "replace" ? 0 : taken.length + 1,
      });
      if (answer.ok) {
        taken.push({ assetId: answer.assetId, size: answer.size });
      } else {
        refusal = answer.message;
      }
    }
    return { taken, refusal };
  };

  const insertPictures = async (files: ReadonlyArray<File>) => {
    const target = slideId;
    if (target === undefined || files.length === 0) {
      return;
    }
    const { taken, refusal } = await takePictures(files, "insert");
    const elements = taken.map(({ assetId, size }, index) => {
      const image = newStudioSlideImage(newElementId(), assetId, size ?? fallbackPictureSize);
      // Several pictures at once step down and right, as pasted copies do.
      return moveBox(image, index * slidePasteStep, index * slidePasteStep);
    });
    if (elements.length > 0) {
      add(target, elements);
    }
    if (refusal !== null) {
      onNotice(refusal);
    }
  };

  const replaceWith = async (elementId: string, file: File) => {
    const target = slideId;
    const {
      taken: [taken],
      refusal,
    } = await takePictures([file], "replace");
    if (refusal !== null) {
      onNotice(refusal);
    }
    if (target === undefined || taken === undefined) {
      return;
    }
    apply([
      {
        type: "update_element",
        slideId: target,
        elementId,
        kind: "image",
        changes: { assetId: taken.assetId, crop: undefined },
      },
    ]);
  };

  const openPicker = (purpose: { readonly replace: string } | "insert") => {
    pickFor.current = purpose;
    inputRef.current?.click();
  };

  const insert = (what: SlideInsert) => {
    if (slideId === undefined) {
      return;
    }
    const id = newElementId();
    switch (what.kind) {
      case "text":
        if (add(slideId, [newStudioSlideTextBox(id)])) {
          editText(id);
        }
        return;
      case "shape":
        add(slideId, [newStudioSlideShape(id, what.shape, theme)]);
        return;
      case "line":
        add(slideId, [newStudioSlideLine(id, theme)]);
        return;
      case "image":
        openPicker("insert");
        return;
      case "table":
        if (add(slideId, [newStudioSlideTable(id, what.rows, what.columns)])) {
          editTable(id);
        }
        return;
      case "chart":
        add(slideId, [newStudioSlideChart(id, what.chartKind)]);
        return;
      default: {
        const exhaustive: never = what;
        void exhaustive;
      }
    }
  };

  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    // Cleared, so choosing the same file again still counts as a choice.
    event.target.value = "";
    const purpose = pickFor.current;
    pickFor.current = "insert";
    if (purpose === "insert") {
      void insertPictures(files);
    } else if (files[0] !== undefined) {
      void replaceWith(purpose.replace, files[0]);
    }
  };

  return {
    insert,
    insertPictures,
    replacePicture: (elementId) => openPicker({ replace: elementId }),
    fileInput: { ref: inputRef, onChange },
  };
};
