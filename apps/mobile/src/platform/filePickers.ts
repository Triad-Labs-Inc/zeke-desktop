import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";
import { maxFilesPerMessage } from "@zeke/shared/messageFileRules";
import type { PickedFile } from "../lib/fileModel.ts";

/**
 * The phone's pickers: the photo library (photos and videos), the camera,
 * and the Files app. Each answers the picked files as `PickedFile`s, none
 * when the person cancels, or a calm problem (a denied camera).
 */

export type PickResult =
  | { readonly kind: "picked"; readonly files: ReadonlyArray<PickedFile> }
  | { readonly kind: "canceled" }
  | { readonly kind: "problem"; readonly problem: string };

/**
 * A picked file's size: the file system's, which the upload reads, else
 * the picker's (it may say the original's, before a JPEG copy), else 0
 * (refused as empty).
 */
const sizeOf = (uri: string, said: number | undefined): number => {
  try {
    const size = new File(uri).size;
    if (Number.isInteger(size) && size > 0) {
      return size;
    }
  } catch {
    // Fall back to what the picker said.
  }
  return said !== undefined && Number.isInteger(said) && said > 0 ? said : 0;
};

/** The last part of a local address, for a picked file with no name. */
const nameFromUri = (uri: string, fallback: string) => {
  const raw = uri.split("/").pop() ?? "";
  let last: string;
  try {
    last = decodeURIComponent(raw);
  } catch {
    // A stray `%` is kept as it is.
    last = raw;
  }
  return last === "" ? fallback : last;
};

const fromImageAssets = (assets: ReadonlyArray<ImagePicker.ImagePickerAsset>): Array<PickedFile> =>
  assets.map((asset) => {
    const isImage = asset.type !== "video";
    return {
      uri: asset.uri,
      name: asset.fileName ?? nameFromUri(asset.uri, isImage ? "Photo.jpg" : "Video.mov"),
      size: sizeOf(asset.uri, asset.fileSize),
      mimeType: asset.mimeType ?? null,
      width: isImage ? asset.width : null,
      height: isImage ? asset.height : null,
      isImage,
    };
  });

const cameraDenied =
  Platform.OS === "ios"
    ? "Zeke can't use the camera. Allow it in Settings › Zeke › Camera, then try again."
    : "Zeke can't use the camera. Allow camera permission in Settings, then try again.";

const couldNotOpen = (what: string) => `Zeke couldn't open ${what}. Try again.`;

/** Photos and videos from the library, up to `room` of them; iOS's picker needs no permission. */
export const pickFromLibrary = async (room: number): Promise<PickResult> => {
  try {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      selectionLimit: Math.max(1, Math.min(room, maxFilesPerMessage)),
      // A HEIC photo arrives as a JPEG, which every Zeke app draws.
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      exif: false,
    });
    return result.canceled
      ? { kind: "canceled" }
      : { kind: "picked", files: fromImageAssets(result.assets) };
  } catch {
    return { kind: "problem", problem: couldNotOpen("your photos") };
  }
};

/** One photo from the camera, after asking for it the first time. */
export const takePhoto = async (): Promise<PickResult> => {
  try {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      return { kind: "problem", problem: cameraDenied };
    }
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], exif: false });
    return result.canceled
      ? { kind: "canceled" }
      : { kind: "picked", files: fromImageAssets(result.assets) };
  } catch {
    return { kind: "problem", problem: couldNotOpen("the camera") };
  }
};

/** Files from the Files app, copied into the app's cache so they can be read a piece at a time. */
export const pickDocuments = async (): Promise<PickResult> => {
  try {
    const result = await DocumentPicker.getDocumentAsync({
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (result.canceled) {
      return { kind: "canceled" };
    }
    return {
      kind: "picked",
      files: result.assets.map((asset) => ({
        uri: asset.uri,
        name: asset.name,
        size: sizeOf(asset.uri, asset.size),
        mimeType: asset.mimeType ?? null,
        width: null,
        height: null,
        isImage: false,
      })),
    };
  } catch {
    return { kind: "problem", problem: couldNotOpen("your files") };
  }
};
