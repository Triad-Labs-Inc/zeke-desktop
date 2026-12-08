import { noSlackNames, type SlackNames, writtenExcerptOf } from "@zeke/shared/mentionClaims";
import { sql, type SQLWrapper } from "drizzle-orm";
import { Schema } from "effect";
import { slackPeople, users } from "./schema.ts";

/**
 * Shared SQL projections and Schema decoders for message-row fragments
 * read by both `messageRows.ts` (channel and thread pages) and
 * `threadRowParts.ts` (the Threads view's and the Inbox's rows).
 *
 * Keeping each projection next to its decoder ensures Slack-author rules
 * (such as external-only company names), recent-replier resolution, and
 * Slack-mention excerpts stay identical everywhere.
 */

/** Who wrote a message, with the name and picture their account has now. */
export interface MessageAuthorDetails {
  readonly userId: string;
  readonly name: string;
  readonly image: string | null;
}

/**
 * The author of a message from Slack who is matched to no member
 * (`messages.slack_author_id` with no `author_user_id`): their Slack name,
 * whether they are a person or an app, their company when they are of
 * another company, and whether Zeke has their picture's address (never
 * the address itself: the desktop app's main process asks for it).
 */
export interface SlackAuthorDetails {
  readonly slackPersonId: string;
  readonly name: string;
  readonly kind: "person" | "app";
  readonly company: string | null;
  readonly hasPicture: boolean;
}

/** One of a thread's recent repliers, with their name now: `null` for an account deleted since. */
export interface ThreadReplierDetails {
  readonly userId: string;
  readonly name: string | null;
  /** Only for someone only in Slack (`slack:` and their Slack person's id): whether they have a picture. */
  readonly hasPicture?: boolean;
}

/**
 * One Slack author by `slack_people`'s primary key, as JSON matching
 * {@link SlackAuthorDetails}, or `null` when `slackAuthorId` is `null`.
 * Only runs the lookup when `slackAuthorId` is non-null.
 */
export const slackAuthorJsonOf = (slackAuthorId: SQLWrapper) => sql<unknown>`case
  when ${slackAuthorId} is null then null else (
    select json_build_object(
      'slackPersonId', author.id, 'name', author.name, 'kind', author.kind,
      'company', case when author.is_external then author.company_name end,
      'hasPicture', author.image_url is not null)
    from ${slackPeople} as author
    where author.id = ${slackAuthorId}
  ) end`;

const SlackAuthorJson = Schema.NullOr(
  Schema.Struct({
    slackPersonId: Schema.String,
    name: Schema.String,
    kind: Schema.Literals(["person", "app"]),
    company: Schema.NullOr(Schema.String),
    hasPicture: Schema.Boolean,
  }),
);

export const decodeSlackAuthor = Schema.decodeUnknownSync(SlackAuthorJson);

/**
 * The repliers a summary names (`recent_replier_ids`, newest first), each
 * with the name its account has now, as JSON: `[{ userId, name }]`, with a
 * `null` name for an account deleted since. Someone only in Slack is
 * `slack:` and their Slack person's id (`replierKeyOf` in `threads.ts`, as
 * reactions name them), named by their Slack name and with whether they
 * have a Slack picture (`hasPicture`, only on such a replier): an app that
 * does not know the form shows a name with no member behind it. One lookup in
 * `users`, or in `slack_people`, by its primary key per id,
 * `maxRecentRepliers` at most.
 */
export const recentRepliersOf = (replierIds: SQLWrapper) => sql<unknown>`(
  select coalesce(
    json_agg(case when slack_replier.id is null
        then json_build_object('userId', named.user_id, 'name', replier.name)
        else json_build_object('userId', named.user_id, 'name', slack_replier.name,
          'hasPicture', slack_replier.image_url is not null) end
      order by named.position),
    '[]'::json)
  from unnest(${replierIds}) with ordinality as named(user_id, position)
  left join ${users} as replier on replier.id = named.user_id
  left join ${slackPeople} as slack_replier
    on slack_replier.id = case when named.user_id like 'slack:%'
      then substr(named.user_id, 7)::uuid end
)`;

const ThreadRepliersRow = Schema.Array(
  Schema.Struct({
    userId: Schema.String,
    name: Schema.NullOr(Schema.String),
    hasPicture: Schema.optionalKey(Schema.Boolean),
  }),
);

export const decodeThreadRepliers = Schema.decodeUnknownSync(ThreadRepliersRow);

/**
 * The people only in Slack a row mentions (`mentions.slackPeople`), with
 * their Slack names now, as JSON: only a row from Slack names any, so this
 * never runs for the rest (the `case`). Each by `slack_people`'s primary
 * key, in the order they were mentioned; one forgotten since drops out, as
 * a deleted account does. This workspace's Slack people by id, none
 * forgotten, as the Slack writer (`slackPeopleAmong` in `mentions.ts`) and
 * the way back to Slack (`findSlackMentionedSlackPeople` in
 * `slackOutbound.ts`) take them.
 */
export const slackMentionPeopleOf = (mentions: SQLWrapper, workspaceId: string) =>
  sql<unknown>`case when ${mentions} -> 'slackPeople' is null then null else (
    select coalesce(
      json_agg(json_build_object('userId', mentioned.id, 'name', mentioned.name)
        order by named.position),
      '[]'::json)
    from jsonb_array_elements_text(${mentions} -> 'slackPeople')
      with ordinality as named(person_id, position)
    join ${slackPeople} as mentioned on mentioned.id = named.person_id::uuid
      and mentioned.workspace_id = ${workspaceId}::uuid
      and mentioned.forgotten_at is null
  ) end`;

export const MentionPeopleRow = Schema.Array(
  Schema.Struct({ userId: Schema.String, name: Schema.String }),
);

export const decodeMentionPeople = Schema.decodeUnknownSync(MentionPeopleRow);

/**
 * The Slack mention names read by {@link slackMentionPeopleOf}, as a map
 * from Slack person id to name (`noSlackNames` when the row named none).
 */
export const slackNamesOfRow = (slackMentionPeople: unknown): SlackNames =>
  slackMentionPeople === null
    ? noSlackNames
    : new Map(
        decodeMentionPeople(slackMentionPeople).map(
          (person) => [person.userId, person.name] as const,
        ),
      );

/**
 * An excerpt Postgres cut (`left()`), with each person only in Slack it
 * names written by name (`writtenExcerptOf`, the one rule of an excerpt):
 * `slackMentionPeople` as {@link slackMentionPeopleOf} read it, `null`
 * for a row naming none.
 */
export const writtenExcerptWith = (excerpt: string, slackMentionPeople: unknown) =>
  slackMentionPeople === null
    ? excerpt
    : writtenExcerptOf(excerpt, slackNamesOfRow(slackMentionPeople)).excerpt;
