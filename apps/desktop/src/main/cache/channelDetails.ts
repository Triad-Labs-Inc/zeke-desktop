import { ChannelView } from "@zeke/shared";
import { Schema } from "effect";

/**
 * A channel's details beside its name (`ChannelView.description`,
 * `archivedAt`, `createdAt`, `createdByName`, and for a channel or a
 * conversation its count of pins, `pinnedCount`), as the `details` column of
 * its cached row keeps them: one JSON object of the encoded fields it has,
 * or NULL for none (a conversation, a row from before the column, or a
 * server from before them), which the view then leaves out.
 */
const CachedChannelDetails = Schema.Struct({
  description: ChannelView.fields.description,
  archivedAt: ChannelView.fields.archivedAt,
  createdAt: ChannelView.fields.createdAt,
  createdByName: ChannelView.fields.createdByName,
  pinnedCount: ChannelView.fields.pinnedCount,
});

const encodeDetails = Schema.encodeSync(CachedChannelDetails);

/** What `view` keeps in the `details` column, or `null` for nothing. */
export const detailsColumnOf = (view: ChannelView): string | null => {
  const { description, archivedAt, createdAt, createdByName, pinnedCount } = view;
  const encoded = encodeDetails({
    ...(description === undefined ? {} : { description }),
    ...(archivedAt === undefined ? {} : { archivedAt }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(createdByName === undefined ? {} : { createdByName }),
    // None is the same as not said, so a channel with no pins keeps no JSON.
    ...(pinnedCount === undefined || pinnedCount === 0 ? {} : { pinnedCount }),
  });
  return Object.keys(encoded).length === 0 ? null : JSON.stringify(encoded);
};

const detailKeys: ReadonlySet<string> = new Set([
  "description",
  "archivedAt",
  "createdAt",
  "createdByName",
  "pinnedCount",
]);

/**
 * The encoded fields a `details` column holds, to spread into a row before
 * `ChannelView` decodes it (which then checks them): none for NULL. Only
 * picks the known detail keys so a corrupt JSON blob cannot overwrite
 * core row fields such as `id` or `name`.
 */
export const detailsOfColumn = (parsed: unknown): Record<string, unknown> => {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (detailKeys.has(key)) {
      picked[key] = value;
    }
  }
  return picked;
};
