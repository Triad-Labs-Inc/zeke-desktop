import { safeLinkUrl } from "@zeke/shared/messageLinks";
import {
  decodeSlackEntities,
  emojiOfSlackName,
  escapeForSlack,
  slackIdPattern,
  slackLinkTarget,
} from "@zeke/shared/slackText";
import { isSlackUnfurlAttachment } from "../linkPreviews/slackUnfurls.ts";

/**
 * Extracts readable Slack mrkdwn from a Slack message's `text`, Block Kit
 * `blocks`, and non-unfurl `attachments`, and detects interactive parts that
 * only work in Slack (`hasInteractiveParts`).
 *
 * Output is Slack mrkdwn ready for `slackTextToZeke` (`packages/shared/src/slackText.ts`):
 * - Block Kit `mrkdwn` text objects, and legacy attachment `pretext`, `text`,
 *   and `fields` values enabled in `mrkdwn_in`, keep Slack tokens (`<@U…>`,
 *   `<#C…|name>`, `<url|label>`, `<!here>`, formatting) so `zekeTextOf`
 *   converts them uniformly.
 * - `plain_text`, `raw_text`, `markdown`, `rich_text` text runs, plain
 *   attachment headings, `footer`, `fallback`, and attachment fields not
 *   enabled in `mrkdwn_in` escape `&`, `<`, and `>` so hostile text can never
 *   smuggle mentions or links into Zeke.
 * - Normal human messages carry both `text` and a mirroring `rich_text` block;
 *   those keep `message.text` verbatim (which also preserves `#channel` /
 *   `@usergroup` labels and outbound echo matching).
 * - Link/permalink/app unfurl attachments (`isSlackUnfurlAttachment`) are never
 *   copied into the body, avoiding duplication with `slackLinkPreviewsOf` and
 *   false edit detection on `message_changed`.
 */

/** Minimal shape of a Slack message needed to extract its text or interactive state. */
export interface SlackMessageBodyInput {
  readonly text?: string | null | undefined;
  readonly subtype?: string | null | undefined;
  readonly bot_id?: string | null | undefined;
  readonly app_id?: string | null | undefined;
  readonly blocks?: ReadonlyArray<unknown> | null | undefined;
  readonly attachments?: ReadonlyArray<unknown> | null | undefined;
}

/** Caps recursion through nested `container` / `carousel` / attachment `blocks`. */
const maxBlockDepth = 4;

/** Interactive elements that only work in Slack (https://docs.slack.dev/reference/block-kit/blocks). */
const interactiveAccessoryTypes = new Set([
  "button",
  "workflow_button",
  "static_select",
  "external_select",
  "users_select",
  "conversations_select",
  "channels_select",
  "multi_static_select",
  "multi_external_select",
  "multi_users_select",
  "multi_conversations_select",
  "multi_channels_select",
  "overflow",
  "datepicker",
  "timepicker",
  "datetimepicker",
  "checkboxes",
  "radio_buttons",
]);

/** Interactive block types that cannot be used inside Zeke. */
const interactiveBlockTypes = new Set(["actions", "input", "context_actions"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readString = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
};

const readTrimmed = (record: Record<string, unknown>, key: string): string =>
  (readString(record, key) ?? "").trim();

const readNumber = (record: Record<string, unknown>, key: string): number | undefined => {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

const readArray = (
  record: Record<string, unknown>,
  key: string,
): ReadonlyArray<unknown> | undefined => {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
};

const readRecord = (
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined => {
  const value = record[key];
  return isRecord(value) ? value : undefined;
};

const readPlainText = (record: Record<string, unknown>, key: string): string => {
  const textObj = readRecord(record, key);
  return textObj === undefined ? "" : readTrimmed(textObj, "text");
};

/**
 * Formats a Slack mrkdwn link token from a validated URL and optional
 * plain-text label. Refuses any URL that does not pass `safeLinkUrl`, so
 * untrusted URL fields (`!channel`, `@U…`, `javascript:…`) can never emit
 * a `<…>` token.
 */
const formatSlackLink = (url: string, label?: string): string => {
  const cleanLabel = label?.replace(/\s+/g, " ").trim() ?? "";
  const safe = safeLinkUrl(url.trim());
  if (safe === undefined) {
    return cleanLabel === "" ? "" : escapeForSlack(cleanLabel);
  }
  const target = slackLinkTarget(safe);
  if (cleanLabel === "" || cleanLabel === url.trim() || cleanLabel === safe) {
    return `<${target}>`;
  }
  return `<${target}|${escapeForSlack(cleanLabel)}>`;
};

/** Wraps single-line, `*`-free mrkdwn in Slack bold markers. */
const wrapBold = (mrkdwn: string): string =>
  mrkdwn === "" || mrkdwn.includes("\n") || mrkdwn.includes("*") ? mrkdwn : `*${mrkdwn}*`;

const boldPlain = (plain: string): string => {
  const trimmed = plain.trim();
  return trimmed === "" ? "" : wrapBold(escapeForSlack(trimmed));
};

const formatBoldTitle = (title: string, url: string): string =>
  url !== "" ? wrapBold(formatSlackLink(url, title)) : boldPlain(title);

/** Renders a Slack `TextObject` (`mrkdwn` or `plain_text`) as Slack mrkdwn. */
const extractTextObject = (raw: unknown): string => {
  if (!isRecord(raw)) {
    return "";
  }
  const text = readTrimmed(raw, "text");
  if (text === "") {
    return "";
  }
  return readString(raw, "type") === "mrkdwn" ? text : escapeForSlack(text);
};

interface RichTextStyle {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
}

const readStyle = (record: Record<string, unknown>): RichTextStyle => {
  const style = readRecord(record, "style");
  return {
    bold: style?.["bold"] === true,
    italic: style?.["italic"] === true,
    strike: style?.["strike"] === true,
    code: style?.["code"] === true,
  };
};

/** Applies rich_text inline styles to one line while keeping surrounding whitespace outside markers. */
const styleRichTextLine = (escapedLine: string, style: RichTextStyle): string => {
  const trimmedStart = escapedLine.trimStart();
  if (trimmedStart === "") {
    return escapedLine;
  }
  const leadingEnd = escapedLine.length - trimmedStart.length;
  const trimmed = trimmedStart.trimEnd();
  const leading = escapedLine.slice(0, leadingEnd);
  const trailing = escapedLine.slice(leadingEnd + trimmed.length);
  let inner = trimmed;
  if (style.code && !inner.includes("`")) {
    inner = `\`${inner}\``;
  }
  if (style.strike) {
    inner = `~${inner}~`;
  }
  if (style.italic) {
    inner = `_${inner}_`;
  }
  if (style.bold) {
    inner = `*${inner}*`;
  }
  return `${leading}${inner}${trailing}`;
};

const applyRichTextStyle = (escapedText: string, style: RichTextStyle): string => {
  if (!style.bold && !style.italic && !style.strike && !style.code) {
    return escapedText;
  }
  return escapedText
    .split("\n")
    .map((line) => styleRichTextLine(line, style))
    .join("\n");
};

const formatUtcDate = (timestampSeconds: number): string => {
  const date = new Date(timestampSeconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const year = date.getUTCFullYear();
  if (year < 1970 || year > 9999) {
    return "";
  }
  return date.toISOString().slice(0, 10);
};

const extractRichTextInline = (raw: unknown): string => {
  if (!isRecord(raw)) {
    return "";
  }
  switch (readString(raw, "type")) {
    case "text": {
      const text = readString(raw, "text");
      return text === undefined ? "" : applyRichTextStyle(escapeForSlack(text), readStyle(raw));
    }
    case "link": {
      const url = readString(raw, "url");
      if (url === undefined) {
        return "";
      }
      const formatted = formatSlackLink(url, readString(raw, "text"));
      return formatted === "" ? "" : applyRichTextStyle(formatted, readStyle(raw));
    }
    case "user": {
      const userId = readString(raw, "user_id");
      return userId !== undefined && slackIdPattern.test(userId) ? `<@${userId}>` : "";
    }
    case "channel": {
      const channelId = readString(raw, "channel_id");
      return channelId !== undefined && slackIdPattern.test(channelId) ? `<#${channelId}>` : "";
    }
    case "usergroup": {
      const groupId = readString(raw, "usergroup_id");
      return groupId !== undefined && slackIdPattern.test(groupId) ? `<!subteam^${groupId}>` : "";
    }
    case "broadcast": {
      const range = readString(raw, "range");
      return range === "here" || range === "channel" || range === "everyone" ? `<!${range}>` : "";
    }
    case "emoji": {
      const name = readTrimmed(raw, "name");
      if (name === "") {
        return "";
      }
      const tone = readNumber(raw, "skin_tone");
      const suffix =
        tone !== undefined && Number.isInteger(tone) && tone >= 2 && tone <= 6
          ? `::skin-tone-${tone}:`
          : ":";
      return `:${escapeForSlack(name)}${suffix}`;
    }
    case "date": {
      const fallback = readTrimmed(raw, "fallback");
      if (fallback !== "") {
        return escapeForSlack(fallback);
      }
      const timestamp = readNumber(raw, "timestamp");
      return timestamp === undefined ? "" : formatUtcDate(timestamp);
    }
    case "color": {
      const value = readTrimmed(raw, "value");
      return value === "" ? "" : escapeForSlack(value);
    }
    default:
      return "";
  }
};

const extractRichTextInlines = (elements: ReadonlyArray<unknown> | undefined): string =>
  (elements ?? []).map(extractRichTextInline).join("");

const extractPreformattedText = (elements: ReadonlyArray<unknown> | undefined): string =>
  (elements ?? [])
    .map((item) => {
      if (!isRecord(item)) {
        return "";
      }
      const type = readString(item, "type");
      if (type === "text") {
        return readString(item, "text") ?? "";
      }
      if (type === "link") {
        return readString(item, "text") ?? readString(item, "url") ?? "";
      }
      return "";
    })
    .join("");

const extractRichTextElement = (raw: unknown): string => {
  if (!isRecord(raw)) {
    return "";
  }
  switch (readString(raw, "type")) {
    case "rich_text_section":
      return extractRichTextInlines(readArray(raw, "elements"));
    case "rich_text_list": {
      const items = readArray(raw, "elements") ?? [];
      const ordered = readString(raw, "style") === "ordered";
      const indent = Math.max(0, Math.min(Math.floor(readNumber(raw, "indent") ?? 0), 4));
      const offset = Math.max(0, Math.floor(readNumber(raw, "offset") ?? 0));
      const lines: Array<string> = [];
      for (const item of items) {
        const text = isRecord(item)
          ? extractRichTextInlines(readArray(item, "elements")).trim()
          : "";
        if (text === "") {
          continue;
        }
        const number = offset + lines.length + 1;
        const prefix =
          indent > 0
            ? `${"  ".repeat(indent)}${ordered ? `${number}.` : "•"} `
            : ordered
              ? `${number}. `
              : "- ";
        lines.push(`${prefix}${text}`);
      }
      return lines.join("\n");
    }
    case "rich_text_quote": {
      const text = extractRichTextInlines(readArray(raw, "elements")).trim();
      if (text === "") {
        return "";
      }
      return text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    }
    case "rich_text_preformatted": {
      const rawCode = extractPreformattedText(readArray(raw, "elements")).replace(/^\n|\n$/g, "");
      if (rawCode.trim() === "") {
        return "";
      }
      // Break every run of 3+ backticks so no length (including 5, 8, ...) can close the fence early.
      const safeCode = escapeForSlack(rawCode).replace(/`{3,}/g, (run) =>
        run.split("").join("\u200b"),
      );
      return `\`\`\`\n${safeCode}\n\`\`\``;
    }
    default:
      return "";
  }
};

const extractRichTextBlock = (record: Record<string, unknown>): string => {
  let combined = "";
  for (const element of readArray(record, "elements") ?? []) {
    const rendered = extractRichTextElement(element);
    if (rendered === "") {
      continue;
    }
    if (combined === "") {
      combined = rendered;
    } else if (combined.endsWith("\n") || rendered.startsWith("\n")) {
      combined += rendered;
    } else {
      combined += `\n${rendered}`;
    }
  }
  return combined.trim();
};

const extractTableCell = (raw: unknown): string => {
  if (!isRecord(raw)) {
    return "";
  }
  switch (readString(raw, "type")) {
    case "raw_text": {
      const text = readTrimmed(raw, "text");
      return text === "" ? "" : escapeForSlack(text.replace(/\s+/g, " "));
    }
    case "raw_number": {
      const text = readTrimmed(raw, "text");
      if (text !== "") {
        return escapeForSlack(text.replace(/\s+/g, " "));
      }
      const value = readNumber(raw, "value");
      return value === undefined ? "" : String(value);
    }
    case "rich_text":
      return extractRichTextBlock(raw)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .join(" ");
    default:
      return "";
  }
};

const extractTableBlock = (record: Record<string, unknown>): string => {
  const lines: Array<string> = [];
  const caption = boldPlain(readTrimmed(record, "caption"));
  if (caption !== "") {
    lines.push(caption);
  }
  for (const rawRow of readArray(record, "rows") ?? []) {
    if (!Array.isArray(rawRow)) {
      continue;
    }
    const cells = rawRow.map(extractTableCell);
    if (cells.some((cell) => cell !== "")) {
      lines.push(cells.join(" | "));
    }
  }
  return lines.join("\n");
};

const extractBlock = (raw: unknown, depth: number): string => {
  if (depth > maxBlockDepth || !isRecord(raw)) {
    return "";
  }
  switch (readString(raw, "type")) {
    case "header":
      return boldPlain(readPlainText(raw, "text"));
    case "section": {
      const parts: Array<string> = [];
      const main = extractTextObject(raw["text"]);
      if (main !== "") {
        parts.push(main);
      }
      for (const field of readArray(raw, "fields") ?? []) {
        const rendered = extractTextObject(field);
        if (rendered !== "") {
          parts.push(rendered);
        }
      }
      return parts.join("\n");
    }
    case "context": {
      const items: Array<string> = [];
      for (const element of readArray(raw, "elements") ?? []) {
        if (isRecord(element) && readString(element, "type") === "image") {
          continue;
        }
        const rendered = extractTextObject(element);
        if (rendered !== "") {
          items.push(rendered);
        }
      }
      if (items.length === 0) {
        return "";
      }
      return items.some((item) => item.includes("\n")) ? items.join("\n") : items.join(" · ");
    }
    case "markdown": {
      // Slack's `markdown` block carries standard Markdown (often LLM output), not
      // Slack mrkdwn; escape `&`, `<`, `>` so raw `<…>` cannot forge mentions or get eaten.
      const text = readTrimmed(raw, "text");
      return text === "" ? "" : escapeForSlack(text);
    }
    case "rich_text":
      return extractRichTextBlock(raw);
    case "table":
    case "data_table":
      return extractTableBlock(raw);
    case "alert":
      return extractTextObject(raw["text"]);
    case "card":
      return [
        extractTextObject(raw["title"]),
        extractTextObject(raw["subtitle"]),
        extractTextObject(raw["body"]),
      ]
        .filter((part) => part !== "")
        .join("\n");
    case "carousel":
      return (readArray(raw, "elements") ?? [])
        .map((card) => extractBlock(card, depth + 1))
        .filter((part) => part !== "")
        .join("\n\n");
    case "container": {
      const parts: Array<string> = [];
      const richTitle = readRecord(raw, "rich_text_title");
      const heading =
        richTitle !== undefined
          ? extractRichTextBlock(richTitle)
          : boldPlain(readPlainText(raw, "title"));
      if (heading !== "") {
        parts.push(heading);
      }
      const subtitle = extractTextObject(raw["subtitle"]);
      if (subtitle !== "") {
        parts.push(subtitle);
      }
      const children = extractBlocks(readArray(raw, "child_blocks"), depth + 1).text;
      if (children !== "") {
        parts.push(children);
      }
      return parts.join("\n\n");
    }
    case "image": {
      const title = readPlainText(raw, "title");
      return title === "" ? "" : escapeForSlack(title);
    }
    case "video": {
      const parts: Array<string> = [];
      const titleText = readPlainText(raw, "title");
      if (titleText !== "") {
        parts.push(formatBoldTitle(titleText, readTrimmed(raw, "title_url")));
      }
      const description = readPlainText(raw, "description");
      if (description !== "") {
        parts.push(escapeForSlack(description));
      }
      return parts.join("\n");
    }
    default:
      return "";
  }
};

interface ExtractedBlocks {
  readonly text: string;
  /** True when at least one non-`rich_text` Block Kit content block produced text. */
  readonly hasLayoutBlock: boolean;
}

const extractBlocks = (
  blocks: ReadonlyArray<unknown> | null | undefined,
  depth: number,
): ExtractedBlocks => {
  const parts: Array<string> = [];
  let hasLayoutBlock = false;
  for (const block of blocks ?? []) {
    const rendered = extractBlock(block, depth);
    if (rendered === "") {
      continue;
    }
    parts.push(rendered);
    if (isRecord(block) && readString(block, "type") !== "rich_text") {
      hasLayoutBlock = true;
    }
  }
  return { text: parts.join("\n\n"), hasLayoutBlock };
};

const hasActionsArray = (value: unknown): boolean => {
  if (!isRecord(value)) {
    return false;
  }
  const actions = readArray(value, "actions");
  return actions !== undefined && actions.length > 0;
};

const hasInteractiveBlock = (raw: unknown, depth: number): boolean => {
  if (depth > maxBlockDepth || !isRecord(raw)) {
    return false;
  }
  const type = readString(raw, "type");
  if (type !== undefined && interactiveBlockTypes.has(type)) {
    return true;
  }
  const accessory = readRecord(raw, "accessory");
  const accessoryType = accessory === undefined ? undefined : readString(accessory, "type");
  if (accessoryType !== undefined && interactiveAccessoryTypes.has(accessoryType)) {
    return true;
  }
  if (type === "card" && hasActionsArray(raw)) {
    return true;
  }
  if (type === "carousel") {
    return (readArray(raw, "elements") ?? []).some((card) => hasInteractiveBlock(card, depth + 1));
  }
  if (type === "container") {
    return (readArray(raw, "child_blocks") ?? []).some((child) =>
      hasInteractiveBlock(child, depth + 1),
    );
  }
  return false;
};

/**
 * Whether the message has interactive controls that only work in Slack:
 * `actions` / `input` / `context_actions` blocks, interactive section
 * accessories, nested blocks inside containers or attachments, or legacy
 * attachment `actions`.
 */
export const hasInteractiveParts = (message: SlackMessageBodyInput): boolean =>
  (message.blocks ?? []).some((block) => hasInteractiveBlock(block, 0)) ||
  (message.attachments ?? []).some(
    (attachment) =>
      hasActionsArray(attachment) ||
      (isRecord(attachment) &&
        (readArray(attachment, "blocks") ?? []).some((block) => hasInteractiveBlock(block, 1))),
  );

const readMrkdwnIn = (record: Record<string, unknown>): ReadonlySet<string> => {
  const fields = new Set<string>();
  for (const entry of readArray(record, "mrkdwn_in") ?? []) {
    if (typeof entry === "string") {
      fields.add(entry);
    }
  }
  return fields;
};

const formatAttachmentField = (value: string, mrkdwnEnabled: boolean): string =>
  mrkdwnEnabled ? value : escapeForSlack(value);

/** Extracts readable Slack mrkdwn from one non-unfurl attachment in visual order. */
const extractNonUnfurlAttachment = (raw: unknown): string => {
  if (!isRecord(raw) || isSlackUnfurlAttachment(raw)) {
    return "";
  }
  const mrkdwnIn = readMrkdwnIn(raw);
  const pretext = formatAttachmentField(readTrimmed(raw, "pretext"), mrkdwnIn.has("pretext"));
  const nestedBlocks = extractBlocks(readArray(raw, "blocks"), 1).text;
  if (nestedBlocks !== "") {
    return pretext === "" ? nestedBlocks : `${pretext}\n\n${nestedBlocks}`;
  }
  const body: Array<string> = [];
  if (pretext !== "") {
    body.push(pretext);
  }
  const authorName = readTrimmed(raw, "author_name");
  if (authorName !== "") {
    const authorLink = readTrimmed(raw, "author_link");
    body.push(
      authorLink !== "" ? formatSlackLink(authorLink, authorName) : escapeForSlack(authorName),
    );
  }
  const title = readTrimmed(raw, "title");
  if (title !== "") {
    body.push(formatBoldTitle(title, readTrimmed(raw, "title_link")));
  }
  const text = readTrimmed(raw, "text");
  if (text !== "") {
    body.push(formatAttachmentField(text, mrkdwnIn.has("text")));
  }
  const fieldsMrkdwn = mrkdwnIn.has("fields");
  for (const rawField of readArray(raw, "fields") ?? []) {
    if (!isRecord(rawField)) {
      continue;
    }
    const fieldTitle = readTrimmed(rawField, "title");
    const fieldValue = formatAttachmentField(readTrimmed(rawField, "value"), fieldsMrkdwn);
    if (fieldTitle !== "" && fieldValue !== "") {
      body.push(
        fieldValue.includes("\n")
          ? `${boldPlain(fieldTitle)}\n${fieldValue}`
          : `${boldPlain(fieldTitle)}: ${fieldValue}`,
      );
    } else if (fieldTitle !== "") {
      body.push(boldPlain(fieldTitle));
    } else if (fieldValue !== "") {
      body.push(fieldValue);
    }
  }
  const footer = readTrimmed(raw, "footer");
  if (footer !== "") {
    // Slack attachment `footer` is plain text, never mrkdwn.
    body.push(escapeForSlack(footer));
  }
  if (body.length > 0) {
    return body.join("\n");
  }
  // Slack `fallback` is plain text, never mrkdwn.
  const fallback = readTrimmed(raw, "fallback");
  return fallback === "" ? "" : escapeForSlack(fallback);
};

/** Legacy fallback when a message has no text, no blocks, and only unfurl/minimal attachments. */
const firstAttachmentFallback = (
  attachments: ReadonlyArray<unknown> | null | undefined,
): string => {
  for (const attachment of attachments ?? []) {
    if (!isRecord(attachment)) {
      continue;
    }
    const mrkdwnIn = readMrkdwnIn(attachment);
    for (const key of ["fallback", "text", "pretext"] as const) {
      const value = readString(attachment, key);
      if (value !== undefined && value.trim() !== "") {
        return key === "fallback"
          ? escapeForSlack(value)
          : formatAttachmentField(value, mrkdwnIn.has(key));
      }
    }
  }
  return "";
};

const stripSchemeAndSlash = (value: string): string => {
  const stripped = value.replace(/^(?:https?:\/\/|mailto:)/i, "");
  let end = stripped.length;
  while (end > 0 && stripped.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return stripped.slice(0, end);
};

/**
 * Normalizes Slack mrkdwn into a plain comparison fingerprint so mirrored
 * `rich_text` blocks and duplicated attachment summaries are recognized
 * despite differences in labels (`<#C1|general>` vs `<#C1>`), list bullets,
 * emoji shortcodes vs Unicode, or inline formatting, while preserving link
 * destinations so distinct links are never collapsed as duplicates.
 */
const normalizeForCompare = (mrkdwn: string): string =>
  decodeSlackEntities(
    mrkdwn
      .replace(/<([^<>|]+)\|([^<>]*)>/g, (_whole, target: string, label: string) => {
        if (target.startsWith("!date^")) {
          return label;
        }
        if (target.startsWith("@") || target.startsWith("#") || target.startsWith("!")) {
          return `<${target}>`;
        }
        const normalizedTarget = stripSchemeAndSlash(target);
        const normalizedLabel = stripSchemeAndSlash(label);
        if (
          normalizedLabel === "" ||
          normalizedLabel.toLowerCase() === normalizedTarget.toLowerCase()
        ) {
          return `<${normalizedTarget}>`;
        }
        return `${normalizedLabel} <${normalizedTarget}>`;
      })
      .replace(
        /<((?:https?:\/\/|mailto:)[^<>|]+)>/gi,
        (_whole, url: string) => `<${stripSchemeAndSlash(url)}>`,
      ),
  )
    .replace(
      /:([a-z0-9_+'-]{1,64}):(?::(skin-tone-[2-6]):)?/g,
      (whole, name: string, tone: string | undefined) =>
        emojiOfSlackName(tone === undefined ? name : `${name}::${tone}`) ?? whole,
    )
    .replaceAll("\uFE0F", "")
    .replaceAll("\uFE0E", "")
    .replace(/^[ \t]*(?:>|•|-|\d+\.)[ \t]+/gm, "")
    .replace(/(<[^<>]+>)|[*_~`]/g, (_whole, token: string | undefined) => token ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const isMirroredRichText = (rawText: string, blocksText: string): boolean => {
  const normBlocks = normalizeForCompare(blocksText);
  return normBlocks === "" || normalizeForCompare(rawText).includes(normBlocks);
};

const isDuplicateNorm = (normCandidate: string, normExisting: string): boolean => {
  if (normCandidate === "" || normExisting === "") {
    return false;
  }
  if (normCandidate === normExisting) {
    return true;
  }
  return normCandidate.length >= 4 && ` ${normExisting} `.includes(` ${normCandidate} `);
};

const isFallbackPrefixNorm = (normRaw: string, normAttachment: string): boolean =>
  normRaw !== "" && `${normAttachment} `.startsWith(`${normRaw} `);

const isBotOrAppMessage = (message: SlackMessageBodyInput): boolean =>
  message.subtype === "bot_message" ||
  (message.bot_id !== undefined && message.bot_id !== null) ||
  (message.app_id !== undefined && message.app_id !== null);

/**
 * Extracts a Slack message's readable mrkdwn body from `blocks`, `text`, and
 * non-unfurl `attachments` in order, without duplicating normal human
 * `rich_text` mirrors or link-unfurl attachments rendered by `slackLinkPreviewsOf`.
 */
export const slackTextOf = (message: SlackMessageBodyInput): string => {
  const rawText = message.text ?? "";
  const hasRawText = rawText.trim() !== "";
  const blocks = extractBlocks(message.blocks, 0);

  let primary = rawText;
  let usedBlocks = false;
  if (blocks.text !== "") {
    if (
      blocks.hasLayoutBlock ||
      !hasRawText ||
      (isBotOrAppMessage(message) && !isMirroredRichText(rawText, blocks.text))
    ) {
      primary = blocks.text;
      usedBlocks = true;
    }
  }

  const attachments = message.attachments;
  if (attachments !== undefined && attachments !== null && attachments.length > 0) {
    const normPrimary = primary.trim() === "" ? "" : normalizeForCompare(primary);
    const keptTexts: Array<string> = [];
    const keptNorms: Array<string> = [];
    for (const attachment of attachments) {
      const extracted = extractNonUnfurlAttachment(attachment);
      if (extracted === "") {
        continue;
      }
      const normExtracted = normalizeForCompare(extracted);
      if (
        (normPrimary !== "" && isDuplicateNorm(normExtracted, normPrimary)) ||
        keptNorms.some((kept) => isDuplicateNorm(normExtracted, kept))
      ) {
        continue;
      }
      keptTexts.push(extracted);
      keptNorms.push(normExtracted);
    }

    if (keptTexts.length > 0) {
      const combinedAttachments = keptTexts.join("\n\n");
      if (primary.trim() === "") {
        return combinedAttachments;
      }
      if (!usedBlocks && isFallbackPrefixNorm(normPrimary, keptNorms.join(" "))) {
        return combinedAttachments;
      }
      return `${primary}\n\n${combinedAttachments}`;
    }
  }

  if (primary.trim() !== "") {
    return primary;
  }

  return firstAttachmentFallback(attachments);
};
