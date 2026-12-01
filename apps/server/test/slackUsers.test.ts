import { assert, describe, it } from "@effect/vitest";
import { InvalidWorkspaceRequest } from "@zeke/shared";
import { Effect, Option } from "effect";
import { decodePeopleCursor, encodePeopleCursor } from "../src/slack/peopleCursor.ts";
import { toPersonInput } from "../src/slack/slackUsers.ts";

/** What Zeke keeps of a Slack user object, and the People tab's cursor. Invented values. */

const teamId = "T0000TEST1";

const read = (user: unknown, emailsReadable = true) =>
  Option.getOrUndefined(toPersonInput(user, teamId, emailsReadable));

describe("reading a Slack user", () => {
  it("keeps a person's names, picture and lower-case email", () => {
    assert.deepStrictEqual(
      read({
        id: "U0000ADA01",
        team_id: teamId,
        name: "ada",
        real_name: "Ada Example",
        is_app_user: true,
        profile: {
          real_name: "Ada Example",
          display_name: "  ada  ",
          email: "Ada@Example.Invalid",
          image_48: "https://avatars.example.invalid/48.png",
          image_72: "http://avatars.example.invalid/72.png",
        },
      }),
      {
        slackUserId: "U0000ADA01",
        slackTeamId: teamId,
        name: "Ada Example",
        displayName: "ada",
        // `http` is never kept; the 48-pixel picture is.
        imageUrl: "https://avatars.example.invalid/48.png",
        email: "ada@example.invalid",
        emailTold: true,
        // `is_app_user` says she authorized the app, not that she is one.
        kind: "person",
        botId: null,
        appId: null,
        isExternal: false,
        companyName: null,
        deleted: false,
      },
    );
  });

  it("keeps no email Slack marks unconfirmed, and says nothing of one it was not told", () => {
    const profile = { real_name: "Ada Example", email: "ada@example.invalid" };
    // https://docs.slack.dev/reference/objects/user-object: `is_email_confirmed`.
    const unconfirmed = read({ id: "U0000ADA01", is_email_confirmed: false, profile });
    assert.isNull(unconfirmed?.email);
    assert.isTrue(unconfirmed?.emailTold);
    const confirmed = read({ id: "U0000ADA01", is_email_confirmed: true, profile });
    assert.strictEqual(confirmed?.email, "ada@example.invalid");
    // A token without `users:read.email`, or an object without the field: not told.
    const noScope = read({ id: "U0000ADA01", profile }, false);
    assert.isNull(noScope?.email);
    assert.isFalse(noScope?.emailTold);
    const noField = read({ id: "U0000ADA01", profile: { real_name: "Ada Example" } });
    assert.isFalse(noField?.emailTold);
    // A field that says none is told.
    assert.isTrue(read({ id: "U0000ADA01", profile: { email: null } })?.emailTold);
  });

  it("takes bots, workflow bots and Slackbot for apps, and keeps no email for them", () => {
    const bot = read({
      id: "U0000APP01",
      team_id: teamId,
      is_bot: true,
      profile: {
        real_name: "Alerts",
        bot_id: "B0000APP01",
        api_app_id: "A0000APP01",
        email: "a@b.invalid",
      },
    });
    assert.strictEqual(bot?.kind, "app");
    assert.strictEqual(bot?.botId, "B0000APP01");
    assert.strictEqual(bot?.appId, "A0000APP01");
    assert.isNull(bot?.email);
    assert.strictEqual(read({ id: "USLACKBOT", team_id: teamId, is_bot: false })?.kind, "app");
    assert.strictEqual(read({ id: "U0000WF001", is_workflow_bot: true })?.kind, "app");
  });

  it("takes another team, a stranger or an external person for another company's", () => {
    for (const user of [
      { id: "U0000EXT01", team_id: "T0000OUT01", profile: { email: "x@y.invalid" } },
      { id: "U0000EXT02", team_id: teamId, is_stranger: true },
      { id: "U0000EXT03", is_external: true },
      { id: "U0000EXT04", profile: { team: "T0000OUT01" } },
    ]) {
      const person = read(user);
      assert.isTrue(person?.isExternal, user.id);
      assert.isNull(person?.email, user.id);
    }
  });

  it("falls back to the handle and then the id for a name, and refuses what is no user", () => {
    assert.strictEqual(read({ id: "U0000NON01", name: "handle" })?.name, "handle");
    assert.strictEqual(read({ id: "U0000NON02" })?.name, "U0000NON02");
    assert.isTrue(read({ id: "U0000DEL01", deleted: true })?.deleted);
    assert.isUndefined(read({ name: "no id" }));
    assert.isUndefined(read("not an object"));
  });
});

/** base64url of `value` as JSON, as a cursor is written. */
const encoded = (value: unknown) =>
  btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

describe("the People tab's cursor", () => {
  it.effect("reads back what it wrote, and refuses anything else", () =>
    Effect.gen(function* () {
      const next = { sortKey: "émile zoë 😀", id: "00000000-0000-4000-8000-000000000001" };
      assert.deepStrictEqual(yield* decodePeopleCursor(encodePeopleCursor(next)), next);
      assert.isNull(yield* decodePeopleCursor(null));
      for (const bad of [
        "***",
        btoa("{}"),
        btoa('["a"]'),
        "x".repeat(2000),
        // A NUL Postgres would refuse, and an id that is no row's.
        encoded(["a\u0000b", next.id]),
        encoded(["a", "not-a-uuid"]),
      ]) {
        const failure = yield* decodePeopleCursor(bad).pipe(Effect.flip);
        assert.instanceOf(failure, InvalidWorkspaceRequest);
      }
    }),
  );
});
