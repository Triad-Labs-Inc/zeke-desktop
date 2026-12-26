import type { GeneratedUiPreview, GeneratedUiSpec } from "@zeke/shared/generatedUi";
import { useEffect, useState } from "react";
import { studioStore, useStudioStore } from "../studioStore.ts";
import { sameStudioScope } from "../studioStoreTypes.ts";

type PicturePreview = Extract<GeneratedUiPreview, { kind: "image" }>;

export type CardPicture =
  | { readonly status: "loading" }
  | { readonly status: "shown"; readonly address: string }
  | { readonly status: "gone" };

const loading: CardPicture = { status: "loading" };
const gone: CardPicture = { status: "gone" };

// Neither part can hold a slash or a line break (`checkGeneratedUi`).
const nameOf = ({ fileId, versionNumber }: PicturePreview) => `${fileId}/${versionNumber}`;

const picturesOf = (spec: GeneratedUiSpec): ReadonlyArray<string> => [
  ...new Set(
    Object.values(spec.elements).flatMap((element) =>
      element.type === "Compare"
        ? element.props.options.flatMap(({ preview }) =>
            preview.kind === "image" ? [nameOf(preview)] : [],
          )
        : [],
    ),
  ),
];

/**
 * A card's pictures, each read once from the private library of the
 * workspace the card was opened in, however often the card is drawn. Their
 * addresses are let go of with the card, or when the workspace changes.
 */
export const useCardPictures = (spec: GeneratedUiSpec) => {
  const [scope] = useState(() => studioStore.getState().scope);
  const isHere = useStudioStore((state) => scope !== null && sameStudioScope(state.scope, scope));
  const [read, setRead] = useState<ReadonlyMap<string, CardPicture>>(new Map());
  // One text, so that drawing the card again does not read them again.
  const wanted = picturesOf(spec).join("\n");

  useEffect(() => {
    if (!isHere || scope === null || wanted === "") {
      return undefined;
    }
    let isOver = false;
    const addresses: string[] = [];
    const readAll = async () => {
      // One after another: a card may name many, each up to the reader's limit.
      for (const name of wanted.split("\n")) {
        const [fileId = "", version = ""] = name.split("/");
        const picture = await studioStore
          .getState()
          .actions.readLibraryPicture(fileId, Number(version), scope)
          .catch(() => null);
        if (isOver) {
          return;
        }
        let shown: CardPicture = gone;
        if (picture !== null) {
          const address = URL.createObjectURL(picture);
          addresses.push(address);
          shown = { status: "shown", address };
        }
        setRead((current) => new Map(current).set(name, shown));
      }
    };
    void readAll();
    return () => {
      isOver = true;
      for (const address of addresses) {
        URL.revokeObjectURL(address);
      }
      setRead(new Map());
    };
  }, [isHere, scope, wanted]);

  return (preview: PicturePreview): CardPicture =>
    isHere ? (read.get(nameOf(preview)) ?? loading) : gone;
};
