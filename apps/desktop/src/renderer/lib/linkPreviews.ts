import type {
  LinkPreviewChangeView,
  LinkPreviewProblem,
  LinkPreviewView,
  MessageViewEncoded,
} from "@zeke/shared";
import { mayChangeLinkPreviews, maxLinkPreviewsPerMessage } from "@zeke/shared/linkPreviewRules";

/**
 * Link previews in the window, as pure functions: how a row carries a
 * message's previews and the person's change of them as one string each
 * (so the memoised rows stay plain values), how the cards are laid out,
 * how tall they are before a row is first drawn, and the words of a
 * change that did not take. The server reads the pages and the main
 * process fetches the pictures; the window only draws.
 */

/** One preview as a row reads it back from {@link linkPreviewsKeyOf}. */
export type ShownLinkPreview = LinkPreviewView;

/**
 * A message's previews as one string, for a memoised row's props; `null`
 * for none, so a message without previews draws no card.
 * {@link linkPreviewsOfKey} reads it back.
 */
export const linkPreviewsKeyOf = (
  previews: ReadonlyArray<ShownLinkPreview> | undefined,
): string | null =>
  previews === undefined || previews.length === 0
    ? null
    : JSON.stringify(previews.slice(0, maxLinkPreviewsPerMessage));

const isOptionalString = (value: unknown) => value === undefined || typeof value === "string";
const isOptionalSize = (value: unknown) =>
  value === undefined || (typeof value === "number" && Number.isInteger(value) && value > 0);

const isShownPreview = (value: unknown): value is ShownLinkPreview => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const get = (key: string): unknown => Reflect.get(value, key);
  const position = get("position");
  return (
    typeof position === "number" &&
    Number.isInteger(position) &&
    position >= 0 &&
    typeof get("url") === "string" &&
    (get("state") === "loading" || get("state") === "ready") &&
    (get("source") === "page" || get("source") === "slack") &&
    isOptionalString(get("siteName")) &&
    isOptionalString(get("title")) &&
    isOptionalString(get("description")) &&
    typeof get("hasImage") === "boolean" &&
    typeof get("hasIcon") === "boolean" &&
    isOptionalSize(get("imageWidth")) &&
    isOptionalSize(get("imageHeight"))
  );
};

/**
 * {@link linkPreviewsKeyOf}'s string read back: only entries of the right
 * shape, the first {@link maxLinkPreviewsPerMessage}; empty for `null` or
 * for a string that does not read.
 */
export const linkPreviewsOfKey = (key: string | null): ReadonlyArray<ShownLinkPreview> => {
  if (key === null) {
    return [];
  }
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return [];
  }
  return Array.isArray(value)
    ? value.filter(isShownPreview).slice(0, maxLinkPreviewsPerMessage)
    : [];
};

/** What a row draws of its message's previews: the cards, and whether its author's items show. */
export interface RowPreviews {
  readonly previews: ReadonlyArray<ShownLinkPreview>;
  /** Its author removed some (`MessageView.linkPreviewsRemoved`): "Show previews". */
  readonly removed: boolean;
  /** The person may remove and show them (`mayChangeLinkPreviews`, while they may post). */
  readonly mayChange: boolean;
}

const noRowPreviews: RowPreviews = { previews: [], removed: false, mayChange: false };

/**
 * A message's previews and the person's rights over them as one string,
 * for a memoised row's props (`mayChangeLinkPreviews`, the main process's
 * rule too, and `canPost`); `null` when the row draws nothing of them (no
 * card, and no "Show previews" to offer). {@link rowPreviewsOfKey} reads
 * it back.
 */
export const rowPreviewsKeyOf = (
  message: Pick<
    MessageViewEncoded,
    "linkPreviews" | "linkPreviewsRemoved" | "isOwn" | "fromSlack" | "deleted" | "event"
  >,
  canPost: boolean,
): string | null => {
  const previews = (message.linkPreviews ?? []).slice(0, maxLinkPreviewsPerMessage);
  const removed = message.linkPreviewsRemoved === true;
  const mayChange = canPost && mayChangeLinkPreviews(message);
  return previews.length === 0 && !(removed && mayChange)
    ? null
    : JSON.stringify({ previews, removed, mayChange });
};

/** {@link rowPreviewsKeyOf}'s string read back, defensively as {@link linkPreviewsOfKey}. */
export const rowPreviewsOfKey = (key: string | null): RowPreviews => {
  if (key === null) {
    return noRowPreviews;
  }
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return noRowPreviews;
  }
  if (typeof value !== "object" || value === null) {
    return noRowPreviews;
  }
  const previews = "previews" in value ? value.previews : undefined;
  return {
    previews: Array.isArray(previews)
      ? previews.filter(isShownPreview).slice(0, maxLinkPreviewsPerMessage)
      : [],
    removed: "removed" in value && value.removed === true,
    mayChange: "mayChange" in value && value.mayChange === true,
  };
};

/**
 * How the cards of a message are drawn: one card with an image is
 * `large` (the image at the card's width under its text); with two or
 * three, each image is a `thumbnail` of 80 pixels at the card's side. A
 * card with no image is compact in either, and never draws an image box.
 */
export type PreviewLayout = "large" | "thumbnail";

export const previewLayoutOf = (previews: ReadonlyArray<ShownLinkPreview>): PreviewLayout =>
  previews.length > 1 ? "thumbnail" : "large";

/** Whether `preview` draws its page's image (a ready card whose page has one). */
export const showsImage = (preview: ShownLinkPreview) =>
  preview.state === "ready" && preview.hasImage;

/** The widest a card is. */
export const previewCardMaxWidth = 440;

/** The tallest a large card's image is. */
export const previewImageMaxHeight = 224;

/** A card's border (1 on each side) and its padding on the sides (14 each). */
const cardSides = 2 + 28;

/**
 * The height of a large card's image in a column `columnWidth` wide: the
 * card's inner width at the shape its page says (16:9 when it says none),
 * never above {@link previewImageMaxHeight}. The box is reserved from
 * this before the picture loads, never from the loaded picture.
 */
export const previewImageHeight = (preview: ShownLinkPreview, columnWidth: number): number => {
  const inner = Math.max(0, Math.min(previewCardMaxWidth, columnWidth) - cardSides);
  const { imageWidth, imageHeight } = preview;
  const ratio =
    imageWidth !== undefined && imageHeight !== undefined && imageWidth > 0
      ? imageHeight / imageWidth
      : 9 / 16;
  return Math.min(previewImageMaxHeight, Math.round(inner * ratio));
};

/** The skeleton's height: its border, 14 + 16 of padding, and its four bars with their gaps. */
const loadingCardHeight = 2 + 30 + 16 + 10 + 12 + 10 + 10 + 8 + 10;

/** The height of a card's text: site row, title and description, two lines each at most. */
const textHeight = (preview: ShownLinkPreview, gap: number) => {
  const parts = [
    18,
    preview.title === undefined ? 0 : 22,
    preview.description === undefined ? 0 : 40,
    preview.source === "slack" ? 20 : 0,
  ].filter((part) => part > 0);
  return parts.reduce((sum, part) => sum + part, 0) + gap * (parts.length - 1);
};

/** The height of one card in `layout`, in a column `columnWidth` wide. */
const cardHeight = (preview: ShownLinkPreview, layout: PreviewLayout, columnWidth: number) => {
  if (preview.state === "loading") {
    return loadingCardHeight;
  }
  const text = textHeight(preview, 6);
  if (!showsImage(preview)) {
    // Border, 12 above and 14 below.
    return 2 + 26 + text;
  }
  if (layout === "thumbnail") {
    return 2 + 24 + Math.max(80, text);
  }
  // The image: 6 of gap and 4 of its own margin above it.
  return 2 + 26 + text + 10 + previewImageHeight(preview, columnWidth);
};

/**
 * How tall `previews` are under a row's text in a column `columnWidth`
 * wide, for the row's estimated height: 8 above the first card, each
 * card's height, 8 between cards. A title or description shorter than
 * two lines makes the card shorter than this; one past it is cut.
 */
export const linkPreviewsHeightOf = (
  previews: ReadonlyArray<ShownLinkPreview>,
  columnWidth: number,
): number => {
  if (previews.length === 0) {
    return 0;
  }
  const layout = previewLayoutOf(previews);
  return previews.reduce((sum, preview) => sum + 8 + cardHeight(preview, layout, columnWidth), 0);
};

/** One message's change as a row reads it back from {@link previewChangeKeyOf}. */
export interface ShownPreviewChange {
  readonly action: LinkPreviewChangeView["action"];
  readonly status: LinkPreviewChangeView["status"];
  readonly problem: LinkPreviewProblem;
}

const problems: ReadonlyArray<LinkPreviewProblem> = [
  "offline",
  "sign-in",
  "not-allowed",
  "not-done",
];

/** The view's changes by message, each as one string for its row ("failed remove offline"). */
export const previewChangesByMessage = (
  changes: ReadonlyArray<LinkPreviewChangeView> | undefined,
): ReadonlyMap<string, string> =>
  new Map(
    (changes ?? []).map((change) => [
      change.messageId,
      `${change.status} ${change.action} ${change.problem ?? "not-done"}`,
    ]),
  );

/** A row's change read back; `null` for none or a string that does not read. */
export const previewChangeOfKey = (key: string | null): ShownPreviewChange | null => {
  if (key === null) {
    return null;
  }
  const [status, action, problem] = key.split(" ");
  const knownProblem = problems.find((candidate) => candidate === problem);
  if (
    (status !== "out" && status !== "failed") ||
    (action !== "remove" && action !== "show") ||
    knownProblem === undefined
  ) {
    return null;
  }
  return { status, action, problem: knownProblem };
};

/** What a change that did not take says after its first sentence. */
const problemSentences: Readonly<Record<Exclude<LinkPreviewProblem, "not-done">, string>> = {
  offline: "You are offline.",
  "sign-in": "Zeke is checking your sign-in.",
  "not-allowed": "You can no longer change this message's previews.",
};

/**
 * The line under a message whose Remove preview or Show previews did not
 * take: "Preview not removed. You are offline.", "Previews not shown
 * again. …".
 */
export const previewChangeLine = (
  action: ShownPreviewChange["action"],
  problem: LinkPreviewProblem,
): string =>
  `${action === "remove" ? "Preview not removed." : "Previews not shown again."} ${
    problem === "not-done"
      ? `Zeke could not ${action === "remove" ? "remove it" : "show them"}.`
      : problemSentences[problem]
  }`;

/** The host of `url` without `www.` (or a trailing dot), or the address itself when it does not read. */
export const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** How many characters of a host the card's site row shows before it cuts the host's start. */
export const shownHostLength = 32;

/**
 * `host` as the card's site row shows it: whole when it fits in `max`
 * characters, else cut at its start with "…", always keeping its last two
 * labels (the domain someone registered, `evil.example`) and as much
 * before them as fits: "paypal.com-account-security.verify-login.evil.example"
 * reads "…urity.verify-login.evil.example". The end is what says whose
 * page it is, so it is never cut, even when the last two labels alone are
 * longer than `max`. This is the first cut; in a card too narrow even for
 * that, the site row's CSS cuts the host again at its start (`SiteRow`).
 */
export const hostCut = (host: string, max = shownHostLength): string => {
  const characters = Array.from(host);
  if (characters.length <= max) {
    return host;
  }
  const domain = Array.from(host.split(".").slice(-2).join("."));
  const keep = Math.max(domain.length, max - 1);
  return `…${characters.slice(characters.length - keep).join("")}`;
};

/**
 * The page's own site name when it says something its host does not, else
 * `undefined`: "PayPal" on `evil.example` is shown, "example.com" on
 * `www.example.com` is not. Only what the page claims; the card always
 * shows the host beside it ({@link siteLabelOf}).
 */
export const siteNameOf = (preview: ShownLinkPreview): string | undefined => {
  const name = preview.siteName?.trim() ?? "";
  if (name === "") {
    return undefined;
  }
  const host = hostOf(preview.url).toLowerCase();
  const said = name.toLowerCase();
  return said === host || said === `www.${host}` ? undefined : name;
};

/**
 * What names the card's site, in words: its site name and its host
 * ("PayPal · evil.example"), or the host alone. A page names itself as it
 * likes, so the host, which it cannot choose, is always there.
 */
export const siteLabelOf = (preview: ShownLinkPreview): string => {
  const name = siteNameOf(preview);
  const host = hostOf(preview.url);
  return name === undefined ? host : `${name} · ${host}`;
};

/** The card's accessible name: "The Daily Ledger: Why more small teams…", else its address. */
export const previewCardName = (preview: ShownLinkPreview): string => {
  if (preview.title !== undefined && preview.title.trim() !== "") {
    return `${siteLabelOf(preview)}: ${preview.title}`;
  }
  const name = siteNameOf(preview);
  return name === undefined ? preview.url : `${name}: ${preview.url}`;
};
