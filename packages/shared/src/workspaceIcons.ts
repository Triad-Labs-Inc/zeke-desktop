import { imageSizeOf } from "./imageSizes.ts";
import {
  detectFileKind,
  fileContentTypes,
  isPreviewKind,
  type PreviewKind,
  previewKinds,
} from "./messageFileRules.ts";
import { uuidPattern } from "./uuids.ts";
import { parseZekeFileUrl } from "./zekeFileUrl.ts";

/**
 * A workspace's picture (its icon), in a file that imports no Effect, so the
 * window, the main process and the server read it with the same rules.
 *
 * - The server keeps one picture per workspace, read from its bytes alone,
 *   never from a name or a `content-type`: PNG, JPEG or WebP. SVG (which can
 *   carry script), GIF, and anything else is refused.
 * - `GET`, `PUT` and `DELETE` {@link workspaceIconPath}: members read it;
 *   owners and admins change it.
 * - The window never holds a token or the server's address: it puts a
 *   `zeke-file:` address of ids only in an `<img>` ({@link workspaceIconPictureUrl}),
 *   which the main process answers with the account's token.
 */

/** The largest picture the server takes: 5 MB. */
export const workspaceIconMaxBytes = 5 * 1024 * 1024;

/**
 * The widest and tallest picture the server takes, by its own header, so a
 * small file cannot decode to an enormous image.
 */
export const workspaceIconMaxSide = 4096;

/** The kinds a workspace picture may be: those a message file's preview may be. */
export const workspaceIconKinds = previewKinds;

export type WorkspaceIconKind = PreviewKind;

/** The `content-type` the server answers for a picture of `kind`. */
export const workspaceIconContentTypeOf = (kind: WorkspaceIconKind) => fileContentTypes[kind];

/**
 * Why bytes cannot be a workspace picture: `too-large`, none at all or more
 * than {@link workspaceIconMaxBytes}; `not-an-image`, not a PNG, JPEG or WebP
 * by its bytes, or a header that says no size; `too-many-pixels`, a side
 * over {@link workspaceIconMaxSide}.
 */
export const workspaceIconProblems = ["too-large", "not-an-image", "too-many-pixels"] as const;

export type WorkspaceIconProblem = (typeof workspaceIconProblems)[number];

/** What the server and the window say about each problem. */
export const workspaceIconSentences: Readonly<Record<WorkspaceIconProblem, string>> = {
  "too-large": "Choose a picture of 5 MB or less.",
  "not-an-image": "Choose a PNG, JPEG or WebP picture.",
  "too-many-pixels": `Choose a picture at most ${workspaceIconMaxSide} pixels wide and tall.`,
};

/** `bytes` as a workspace picture's kind, or why they cannot be one. */
export const workspaceIconOf = (
  bytes: Uint8Array,
): { readonly kind: WorkspaceIconKind } | { readonly problem: WorkspaceIconProblem } => {
  if (bytes.length === 0 || bytes.length > workspaceIconMaxBytes) {
    return { problem: "too-large" };
  }
  const kind = detectFileKind(bytes);
  const size = isPreviewKind(kind) ? imageSizeOf(bytes) : null;
  if (!isPreviewKind(kind) || size === null) {
    return { problem: "not-an-image" };
  }
  if (size.width > workspaceIconMaxSide || size.height > workspaceIconMaxSide) {
    return { problem: "too-many-pixels" };
  }
  return { kind };
};

/**
 * The server path of a workspace's picture: `GET` reads it (any member),
 * `PUT` with its raw bytes replaces it and `DELETE` removes it (owners and
 * admins). `version`, a workspace's `iconVersion`, makes the address name
 * one picture for ever, so the answer may be kept.
 */
export const workspaceIconPath = (workspaceId: string, version?: number) =>
  `/api/workspaces/${encodeURIComponent(workspaceId)}/icon${
    version === undefined ? "" : `?v=${version}`
  }`;

/** The host of a workspace picture's address in the app's scheme. */
export const workspaceIconPictureHost = "workspace-icon";

/** What names one workspace picture, as the window has it. */
export interface WorkspaceIconPicturePlace {
  readonly accountId: string;
  readonly workspaceId: string;
  /** The workspace's `iconVersion`: a new picture is a new address. */
  readonly version: number;
}

/**
 * The window's address of a workspace's picture:
 * `zeke-file://workspace-icon/<accountId>/<workspaceId>/<version>`.
 */
export const workspaceIconPictureUrl = (place: WorkspaceIconPicturePlace) =>
  `zeke-file://${workspaceIconPictureHost}/${[
    place.accountId,
    place.workspaceId,
    String(place.version),
  ]
    .map(encodeURIComponent)
    .join("/")}`;

/** A version: a positive whole number without leading zeros, small enough to be exact. */
const versionPattern = /^[1-9][0-9]{0,14}$/;

/**
 * {@link workspaceIconPictureUrl}'s address read back, or `undefined` for
 * anything else (`parseZekeFileUrl`), a workspace id that is not a UUID,
 * or a version that is not a positive whole number.
 */
export const readWorkspaceIconPictureUrl = (
  address: string,
): WorkspaceIconPicturePlace | undefined => {
  const read = parseZekeFileUrl(address, workspaceIconPictureHost, 2);
  const [workspaceId = "", version = ""] = read?.parts ?? [];
  if (read === undefined || !uuidPattern.test(workspaceId) || !versionPattern.test(version)) {
    return undefined;
  }
  return { accountId: read.accountId, workspaceId, version: Number(version) };
};
