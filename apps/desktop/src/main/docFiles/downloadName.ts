import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import type { DownloadFormat } from "../../downloadFormats.ts";
import { safeDownloadName } from "../messageFiles/messageFileLists.ts";

/** `title` as the start of a file name: as it reads, without what a file name cannot hold. */
export const downloadStemOf = (title: string): string => {
  const stem = studioDisplayTitle(title)
    .replace(/\s+/g, " ")
    .replace(/ ?[/\\:]+ ?/g, "-")
    .replace(/[<>"|?*]+/g, "")
    // A leading dot hides a file.
    .replace(/^[\s.-]+|[\s.]+$/g, "");
  return stem === "" ? "Untitled" : stem;
};

/**
 * The name of `title`'s file in `format`, for every kind and wherever it is
 * saved: cleaned, and short enough for any disk (`safeDownloadName`).
 */
export const downloadNameOf = (title: string, format: DownloadFormat): string => {
  const stem = downloadStemOf(title);
  return safeDownloadName(stem.toLowerCase().endsWith(`.${format}`) ? stem : `${stem}.${format}`);
};
