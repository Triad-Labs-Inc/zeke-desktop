import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";
import { docImageProblem } from "@zeke/shared/docImageRules";
import {
  docImageConvertedMaxSide,
  docImageConvertedQuality,
  docImageCopy,
  docImagePickPlan,
} from "../lib/docMediaModel.ts";
import { expoFilePlatform } from "./fileTransfer.ts";

/**
 * One image for a doc from the phone's pickers: the photo library, the
 * camera or the Files app, as a message's attachments are picked
 * (`filePickers.ts`). A photo the server would refuse as it is (HEIC from
 * Files or the camera, or one over its size or pixel limits) is drawn
 * again as a JPEG that fits, with `expo-image-manipulator`, decoded
 * already downsampled. The picker's copy in the cache goes once read.
 */

export type DocImageSource = "library" | "camera" | "files";

export type DocImagePick =
  | { readonly kind: "picked"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly kind: "canceled" }
  | { readonly kind: "problem"; readonly problem: string };

/**
 * The largest picked file read at all: a HEIC or RAW photo may be larger
 * than a doc takes and still convert, but nothing past this is loaded.
 */
const pickedMaxBytes = 80 * 1024 * 1024;

const cameraDenied =
  Platform.OS === "ios"
    ? "Zeke can't use the camera. Allow it in Settings › Zeke › Camera, then try again."
    : "Zeke can't use the camera. Allow camera permission in Settings, then try again.";

const couldNotOpen = (what: string) => `Zeke couldn't open ${what}. Try again.`;

/** The picked file's local address, or why there is none. */
const pickUri = async (
  source: DocImageSource,
): Promise<
  | { readonly kind: "uri"; readonly uri: string }
  | { readonly kind: "canceled" }
  | { readonly kind: "problem"; readonly problem: string }
> => {
  switch (source) {
    case "library": {
      try {
        const result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ["images"],
          allowsMultipleSelection: false,
          // A HEIC photo arrives as a JPEG, which every Zeke app draws.
          preferredAssetRepresentationMode:
            ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
          exif: false,
        });
        const asset = result.canceled ? undefined : result.assets[0];
        return asset === undefined ? { kind: "canceled" } : { kind: "uri", uri: asset.uri };
      } catch {
        return { kind: "problem", problem: couldNotOpen("your photos") };
      }
    }
    case "camera": {
      try {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!permission.granted) return { kind: "problem", problem: cameraDenied };
        const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], exif: false });
        const asset = result.canceled ? undefined : result.assets[0];
        return asset === undefined ? { kind: "canceled" } : { kind: "uri", uri: asset.uri };
      } catch {
        return { kind: "problem", problem: couldNotOpen("the camera") };
      }
    }
  }
  // The Files app.
  try {
    const result = await DocumentPicker.getDocumentAsync({
      type: ["image/*"],
      multiple: false,
      copyToCacheDirectory: true,
    });
    const asset = result.canceled ? undefined : result.assets[0];
    return asset === undefined ? { kind: "canceled" } : { kind: "uri", uri: asset.uri };
  } catch {
    return { kind: "problem", problem: couldNotOpen("your files") };
  }
};

/** The image at `uri` drawn again as a JPEG that fits a doc; its temporary file goes at once. */
const convertToJpeg = async (uri: string): Promise<Uint8Array<ArrayBuffer>> => {
  const context = ImageManipulator.manipulate(uri, {
    maxWidth: docImageConvertedMaxSide,
    maxHeight: docImageConvertedMaxSide,
  });
  const image = await context.renderAsync().finally(() => context.release());
  try {
    const saved = await image.saveAsync({
      compress: docImageConvertedQuality,
      format: SaveFormat.JPEG,
    });
    const file = new File(saved.uri);
    try {
      return await file.bytes();
    } finally {
      try {
        file.delete();
      } catch {
        // Already gone; iOS empties the cache in time anyway.
      }
    }
  } finally {
    image.release();
  }
};

/** Reads the picked image, converting it once when the server would refuse it as it is. */
const readPicked = async (uri: string): Promise<DocImagePick> => {
  const file = new File(uri);
  if (file.size > pickedMaxBytes) {
    return { kind: "problem", problem: docImageCopy.tooBig };
  }
  const bytes = await file.bytes();
  const plan = docImagePickPlan(docImageProblem(bytes), false);
  if (plan.kind === "upload") return { kind: "picked", bytes };
  if (plan.kind === "refuse") return { kind: "problem", problem: plan.problem };
  const converted = await convertToJpeg(uri);
  const after = docImagePickPlan(docImageProblem(converted), true);
  return after.kind === "upload"
    ? { kind: "picked", bytes: converted }
    : {
        kind: "problem",
        problem: after.kind === "refuse" ? after.problem : docImageCopy.notPicked,
      };
};

/** One image for a doc from `source`, ready to upload, or why not. */
export const pickDocImage = async (source: DocImageSource): Promise<DocImagePick> => {
  const picked = await pickUri(source);
  if (picked.kind !== "uri") return picked;
  try {
    return await readPicked(picked.uri);
  } catch {
    return { kind: "problem", problem: docImageCopy.notPicked };
  } finally {
    // Only a copy in the app's cache goes: never a file the picker read in place.
    expoFilePlatform.upload.discardPicked(picked.uri);
  }
};
