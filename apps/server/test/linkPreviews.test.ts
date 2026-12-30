import { assert, describe, it } from "@effect/vitest";
import { onDatabase } from "./testRoutes.ts";
import { admitLinkPreviewUserFetch } from "@zeke/db";
import {
  ageLinkPreviewUserReadsForTests,
  hasLinkPreviewUserReadsForTests,
  readLinkPreviewPagesForTests,
  setLinkPreviewPageForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  FileNotFound,
  linkPreviewPicturePath,
  removeLinkPreviewPath,
  showLinkPreviewsPath,
  workspaceLinkPreviewsPath,
  type LinkPreview,
  MessageChanges,
  MessageEdited,
  MessageLinkPreviewsChanged,
  MessagePage,
  messagePath,
  messagesBeforePath,
  messagesByPositionPath,
  messagesChangedAfterPath,
  MessageSent,
  sendMessagePath,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  workspaceChannelsPath,
  workspacesPath,
} from "@zeke/shared";
import { Effect, Logger } from "effect";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { linkPreviewPageLimit, linkPreviewPictureLimit } from "../src/live/windowLimits.ts";
import { type PictureCache, pictureCacheOrigin } from "../src/pictureCache.ts";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import { makeRecordingRooms } from "./testRooms.ts";
import type { Rooms } from "../src/Rooms.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Link previews through the routes, against the real local Postgres, with
 * a stand-in for the web: `site` answers the pages and pictures the test
 * gives it, and resolves every name to a public address unless the test
 * says otherwise. No test reaches the network. The rooms run background
 * work inline, so a send's reads of its pages are done when it answers.
 */

/** A PNG's signature and `IHDR` chunk, `width` by `height`: enough for its kind and size. */
const png = (width = 64, height = 32) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

const page = (head: string) =>
  `<!doctype html><html><head>${head}</head><body><p>Not read: secret body text</p></body></html>`;

interface FakeSite {
  readonly fetch: typeof globalThis.fetch;
  readonly resolve: (host: string) => Effect.Effect<ReadonlyArray<string>>;
  /** Every address fetched, in order. */
  readonly fetched: Array<string>;
  readonly answers: Map<string, () => Response>;
  /** Host names that resolve to a private address. */
  readonly privateHosts: Set<string>;
}

const makeSite = (): FakeSite => {
  const fetched: Array<string> = [];
  const answers = new Map<string, () => Response>();
  const privateHosts = new Set<string>();
  return {
    fetched,
    answers,
    privateHosts,
    fetch: (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      fetched.push(url);
      const answer = answers.get(url);
      return Promise.resolve(
        answer === undefined ? new Response("missing", { status: 404 }) : answer(),
      );
    },
    resolve: (host) =>
      Effect.succeed(privateHosts.has(host) ? ["10.0.0.7"] : ["93.184.216.34", "2606:4700::1111"]),
  };
};

const html =
  (body: string, type = "text/html; charset=utf-8") =>
  () =>
    new Response(body, { status: 200, headers: { "content-type": type } });

const image =
  (bytes: Uint8Array, type = "image/png") =>
  () =>
    new Response(bytes.slice(), { status: 200, headers: { "content-type": type } });

/** The `LinkPreviews` of the team's database over `site`. */
const previewsOver = (team: Team, site: FakeSite, cache?: PictureCache) =>
  LinkPreviews.fromDatabase(team.database, {
    fetch: site.fetch,
    resolve: site.resolve,
    publicOrigin: "http://localhost:1337",
    sweepOnly: [team.workspaceId],
    ...(cache === undefined ? {} : { cache }),
  });

/** The team's routes with a `LinkPreviews` over `site`. */
const previewsFetch = (
  team: Team,
  site: FakeSite,
  rooms: Rooms["Service"] = team.recordedRooms.rooms,
  cache?: PictureCache,
) =>
  makeTestFetch(team.auth, {
    workspaces: team.workspaces,
    members: team.members,
    channels: team.channels,
    conversations: team.conversations,
    messages: team.messages,
    routingNotes: team.routingNotes,
    rooms,
    linkPreviews: previewsOver(team, site, cache),
  });

type Fetch = ReturnType<typeof previewsFetch>;

const generalOf = (team: Team, fetch: Fetch) =>
  Effect.gen(function* () {
    const list = yield* expectJson(
      yield* fetch(workspaceChannelsPath(team.workspaceId), { headers: bearer(team.ada.token) }),
      200,
      ChannelList,
    );
    return list.channels[0]?.id ?? "";
  });

const send = (fetch: Fetch, team: Team, session: TestSession, channelId: string, text: string) =>
  Effect.flatMap(
    fetch(
      sendMessagePath(team.workspaceId, channelId, { positions: true }),
      jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), text }),
    ),
    (response) => expectJson(response, 200, MessageSent),
  );

/** The message `id` as the newest page by position shows it. */
const shown = (fetch: Fetch, team: Team, session: TestSession, channelId: string, id: string) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* fetch(messagesByPositionPath(team.workspaceId, channelId), {
        headers: bearer(session.token),
      }),
      200,
      MessagePage,
    );
    const message = answer.messages.find((candidate) => candidate.id === id);
    assert.isDefined(message);
    return message ?? answer.messages[0]!;
  });

const previewsOf = (message: { readonly linkPreviews?: ReadonlyArray<LinkPreview> }) =>
  message.linkPreviews ?? [];

const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

describe("link previews", () => {
  it.effect(
    "reads a page after the send, shows it by position only, and serves its picture",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(
            "https://news.example.com/story",
            html(
              page(
                `<title>Fallback</title><meta property="og:title" content="A &amp; B <b>story</b>">` +
                  `<meta property="og:description" content="  Two\n lines  ">` +
                  `<meta property="og:site_name" content="News">` +
                  `<meta property="og:image" content="/pic.png">` +
                  `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">` +
                  `<link rel="icon" href="https://news.example.com/icon.png">`,
              ),
            ),
          );
          site.answers.set("https://news.example.com/pic.png", image(png(1200, 630)));
          site.answers.set("https://news.example.com/icon.png", image(png(32, 32)));
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          takeTold(team);

          const sent = yield* send(
            fetch,
            team,
            team.linus,
            general,
            "Read https://news.example.com/story",
          );
          // The answer was read before the page: a placeholder.
          assert.deepStrictEqual(previewsOf(sent.message), [
            {
              position: 0,
              url: "https://news.example.com/story",
              state: "loading",
              source: "page",
              hasImage: false,
              hasIcon: false,
            },
          ]);
          // The read stamped the message and told the room quietly.
          const told = takeTold(team);
          const quiet = told.filter((command) => command.kind === "MessagesChanged");
          assert.strictEqual(quiet.length, 1);
          assert.deepInclude(quiet[0], {
            reactionOnly: true,
            countsChanged: false,
            mentioned: null,
          });

          const message = yield* shown(fetch, team, team.ada, general, sent.message.id);
          assert.deepStrictEqual(previewsOf(message), [
            {
              position: 0,
              url: "https://news.example.com/story",
              state: "ready",
              source: "page",
              siteName: "News",
              title: "A & B story",
              description: "Two lines",
              hasImage: true,
              hasIcon: true,
              imageWidth: 1200,
              imageHeight: 630,
            },
          ]);
          assert.isNotNull(message.change);
          assert.isNull(message.editedAt ?? null);

          // By sequence the answer is what it always was.
          const bySequence = yield* bodyText(
            yield* fetch(messagesBeforePath(team.workspaceId, general), {
              headers: bearer(team.ada.token),
            }),
          );
          assert.notInclude(bySequence, "linkPreviews");
          assert.notInclude(bySequence, "News");
          const changes = yield* bodyText(
            yield* fetch(messagesChangedAfterPath(team.workspaceId, general, { changedAfter: 0 }), {
              headers: bearer(team.ada.token),
            }),
          );
          assert.notInclude(changes, "linkPreviews");

          // The picture and the icon, through our route only.
          const picture = yield* fetch(
            linkPreviewPicturePath(team.workspaceId, general, sent.message.id, 0, "image"),
            { headers: bearer(team.mary.token) },
          );
          // Mary is a guest outside general: the channel's one 404.
          assert.strictEqual(picture.status, 404);
          const ok = yield* fetch(
            linkPreviewPicturePath(team.workspaceId, general, sent.message.id, 0, "image"),
            { headers: bearer(team.ada.token) },
          );
          assert.strictEqual(ok.status, 200);
          assert.strictEqual(ok.headers.get("content-type"), "image/png");
          assert.strictEqual(ok.headers.get("x-content-type-options"), "nosniff");
          assert.include(ok.headers.get("content-security-policy") ?? "", "sandbox");
          assert.include(ok.headers.get("cache-control") ?? "", "no-store");
          assert.deepStrictEqual(
            new Uint8Array(yield* Effect.promise(() => ok.arrayBuffer())),
            png(1200, 630),
          );
          const icon = yield* fetch(
            linkPreviewPicturePath(team.workspaceId, general, sent.message.id, 0, "icon"),
            { headers: bearer(team.ada.token) },
          );
          assert.strictEqual(icon.status, 200);
          // A position with no preview is the one 404.
          yield* expectJson(
            yield* fetch(
              linkPreviewPicturePath(team.workspaceId, general, sent.message.id, 1, "image"),
              { headers: bearer(team.ada.token) },
            ),
            404,
            FileNotFound,
          );
          // The body after the head was never needed; nothing but HTTPS was fetched.
          assert.isTrue(site.fetched.every((url) => url.startsWith("https://news.example.com/")));
        }),
      ),
    timeout,
  );

  it.effect(
    "previews the first three different links, and a second message reads no page again",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          for (const name of ["one", "two", "three", "four"]) {
            site.answers.set(
              `https://${name}.example.com/`,
              html(page(`<meta property="og:title" content="${name}">`)),
            );
          }
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(
            fetch,
            team,
            team.linus,
            general,
            "one.example.com https://one.example.com two.example.com `four.example.com` three.example.com four.example.com",
          );
          assert.deepStrictEqual(
            previewsOf(sent.message).map((preview) => preview.url),
            ["https://one.example.com/", "https://two.example.com/", "https://three.example.com/"],
          );
          assert.strictEqual(site.fetched.length, 3);
          const again = yield* send(
            fetch,
            team,
            team.ada,
            general,
            "again https://one.example.com/",
          );
          // Already read in this workspace: ready at once, nothing fetched.
          assert.deepStrictEqual(
            previewsOf(again.message).map((preview) => [preview.state, preview.title]),
            [["ready", "one"]],
          );
          assert.strictEqual(site.fetched.length, 3);
        }),
      ),
    timeout,
  );

  it.effect(
    "shows no preview for a page with nothing to show, one that is not HTML, or one that leads somewhere private",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set("https://bare.example.com/", html("<html><head></head></html>"));
          site.answers.set(
            "https://json.example.com/",
            html('{"og:title":"x"}', "application/json"),
          );
          site.answers.set(
            "https://hop.example.com/",
            () =>
              new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
          );
          site.privateHosts.add("inside.example.com");
          site.answers.set(
            "https://inside.example.com/",
            html(page('<meta property="og:title" content="secret">')),
          );
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          for (const host of ["bare", "json", "hop", "inside"]) {
            const sent = yield* send(
              fetch,
              team,
              team.linus,
              general,
              `https://${host}.example.com/`,
            );
            const message = yield* shown(fetch, team, team.linus, general, sent.message.id);
            assert.deepStrictEqual(previewsOf(message), [], host);
          }
          // The redirect into the metadata address and the private name were never fetched.
          assert.notInclude(site.fetched, "http://169.254.169.254/");
          assert.notInclude(site.fetched, "https://inside.example.com/");
        }),
      ),
    timeout,
  );

  it.effect(
    "the workspace's switch: owners and admins only; off, nothing is read, shown or served",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(
            "https://on.example.com/",
            html(
              page(
                '<meta property="og:title" content="On"><meta property="og:image" content="https://on.example.com/p.png">',
              ),
            ),
          );
          site.answers.set("https://on.example.com/p.png", image(png()));
          site.answers.set(
            "https://off.example.com/",
            html(page('<meta property="og:title" content="Off">')),
          );
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const before = yield* send(fetch, team, team.linus, general, "https://on.example.com/");

          const list = yield* expectJson(
            yield* fetch(workspacesPath, { headers: bearer(team.linus.token) }),
            200,
            WorkspaceList,
          );
          assert.isTrue(list.workspaces.find((one) => one.id === team.workspaceId)?.linkPreviews);

          for (const session of [team.linus, team.mary]) {
            yield* expectJson(
              yield* fetch(
                workspaceLinkPreviewsPath(team.workspaceId),
                jsonRequest("PUT", session.token, { on: false }),
              ),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          takeTold(team);
          const off = yield* expectJson(
            yield* fetch(
              workspaceLinkPreviewsPath(team.workspaceId),
              jsonRequest("PUT", team.grace.token, { on: false }),
            ),
            200,
            Workspace,
          );
          assert.isFalse(off.linkPreviews);
          assert.isTrue(
            takeTold(team).some(
              (command) => command.kind === "NotesRefreshed" && command.membersChanged,
            ),
          );

          const fetchedBefore = site.fetched.length;
          const during = yield* send(fetch, team, team.linus, general, "https://off.example.com/");
          assert.deepStrictEqual(previewsOf(during.message), []);
          assert.strictEqual(site.fetched.length, fetchedBefore);
          assert.deepStrictEqual(
            previewsOf(yield* shown(fetch, team, team.linus, general, before.message.id)),
            [],
          );
          yield* expectJson(
            yield* fetch(
              linkPreviewPicturePath(team.workspaceId, general, before.message.id, 0, "image"),
              { headers: bearer(team.linus.token) },
            ),
            404,
            FileNotFound,
          );

          // On again: the earlier card comes back; the one sent while off never had a read.
          yield* expectJson(
            yield* fetch(
              workspaceLinkPreviewsPath(team.workspaceId),
              jsonRequest("PUT", team.ada.token, { on: true }),
            ),
            200,
            Workspace,
          );
          assert.strictEqual(
            previewsOf(yield* shown(fetch, team, team.linus, general, before.message.id))[0]?.title,
            "On",
          );
          // A body that is not the right shape is a 400.
          const invalid = yield* fetch(
            workspaceLinkPreviewsPath(team.workspaceId),
            jsonRequest("PUT", team.ada.token, { on: "yes" }),
          );
          assert.strictEqual(invalid.status, 400);
        }),
      ),
    timeout,
  );

  it.effect(
    "Remove preview and Show previews: the author's alone, a quiet change that keeps the text",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          for (const name of ["a", "b"]) {
            site.answers.set(
              `https://${name}.example.com/`,
              html(page(`<meta property="og:title" content="${name}">`)),
            );
          }
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(fetch, team, team.linus, general, "a.example.com b.example.com");
          const id = sent.message.id;
          const removePath = removeLinkPreviewPath(team.workspaceId, general, id, {
            positions: true,
          });

          // Owners, admins and anyone else are refused.
          for (const session of [team.ada, team.grace]) {
            const refused = yield* expectJson(
              yield* fetch(
                removePath,
                jsonRequest("POST", session.token, { url: "https://a.example.com/" }),
              ),
              403,
              WorkspaceActionNotAllowed,
            );
            assert.include(refused.message, "Only the person who wrote");
          }
          takeTold(team);
          const removed = yield* expectJson(
            yield* fetch(
              removePath,
              jsonRequest("POST", team.linus.token, { url: "https://a.example.com/" }),
            ),
            200,
            MessageLinkPreviewsChanged,
          );
          assert.deepStrictEqual(
            previewsOf(removed.message).map((preview) => [preview.position, preview.title]),
            [[1, "b"]],
          );
          assert.strictEqual(removed.message.text, "a.example.com b.example.com");
          assert.isNull(removed.message.editedAt ?? null);
          // By position it says one was removed, for "Show previews"; by sequence nothing.
          assert.strictEqual(removed.message.linkPreviewsRemoved, true);
          assert.strictEqual(
            (yield* shown(fetch, team, team.ada, general, id)).linkPreviewsRemoved,
            true,
          );
          const removedBySequence = yield* bodyText(
            yield* fetch(messagesBeforePath(team.workspaceId, general), {
              headers: bearer(team.ada.token),
            }),
          );
          assert.notInclude(removedBySequence, "linkPreviewsRemoved");
          const told = takeTold(team);
          assert.strictEqual(told.length, 1);
          assert.deepInclude(told[0], { kind: "MessagesChanged", reactionOnly: true });

          // Removing it again changes nothing and tells nobody.
          yield* expectJson(
            yield* fetch(
              removePath,
              jsonRequest("POST", team.linus.token, { url: "https://a.example.com/" }),
            ),
            200,
            MessageLinkPreviewsChanged,
          );
          assert.deepStrictEqual(takeTold(team), []);
          // Everyone sees it gone; the change catch-up carries it.
          const changes = yield* expectJson(
            yield* fetch(
              messagesChangedAfterPath(team.workspaceId, general, {
                changedAfter: 0,
                positions: true,
              }),
              { headers: bearer(team.ada.token) },
            ),
            200,
            MessageChanges,
          );
          assert.deepStrictEqual(
            previewsOf(changes.messages.find((message) => message.id === id) ?? {}).map(
              (preview) => preview.title,
            ),
            ["b"],
          );
          // Its picture route answers the one 404 too.
          yield* expectJson(
            yield* fetch(linkPreviewPicturePath(team.workspaceId, general, id, 0, "image"), {
              headers: bearer(team.ada.token),
            }),
            404,
            FileNotFound,
          );

          const showPath = showLinkPreviewsPath(team.workspaceId, general, id, { positions: true });
          yield* expectJson(
            yield* fetch(showPath, jsonRequest("POST", team.ada.token, {})),
            403,
            WorkspaceActionNotAllowed,
          );
          const back = yield* expectJson(
            yield* fetch(showPath, jsonRequest("POST", team.linus.token, {})),
            200,
            MessageLinkPreviewsChanged,
          );
          assert.deepStrictEqual(
            previewsOf(back.message).map((preview) => preview.title),
            ["a", "b"],
          );
          assert.notProperty(back.message, "linkPreviewsRemoved");
          assert.notProperty(
            yield* shown(fetch, team, team.ada, general, id),
            "linkPreviewsRemoved",
          );

          // An edit keeps a kept link's removal and drops a link's preview with the link.
          yield* fetch(
            removePath,
            jsonRequest("POST", team.linus.token, { url: "https://b.example.com/" }),
          );
          const edited = yield* expectJson(
            yield* fetch(
              messagePath(team.workspaceId, general, id, { positions: true }),
              jsonRequest("PATCH", team.linus.token, { text: "b.example.com only" }),
            ),
            200,
            MessageEdited,
          );
          assert.deepStrictEqual(previewsOf(edited.message), []);
          // A body without a url is a 400, without the JSON type too.
          const missing = yield* fetch(removePath, jsonRequest("POST", team.linus.token, {}));
          assert.strictEqual(missing.status, 400);
          const noJson = yield* fetch(removePath, {
            method: "POST",
            headers: bearer(team.linus.token),
            body: JSON.stringify({ url: "https://b.example.com/" }),
          });
          assert.strictEqual(noJson.status, 400);
          void jsonHeaders;
        }),
      ),
    timeout,
  );

  it.effect(
    "an edit previews only its new link",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          for (const name of ["old", "new"]) {
            site.answers.set(
              `https://${name}.example.com/`,
              html(page(`<meta property="og:title" content="${name}">`)),
            );
          }
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(fetch, team, team.linus, general, "old.example.com");
          assert.deepStrictEqual(site.fetched, ["https://old.example.com/"]);
          const edited = yield* expectJson(
            yield* fetch(
              messagePath(team.workspaceId, general, sent.message.id, { positions: true }),
              jsonRequest("PATCH", team.linus.token, {
                text: "old.example.com and new.example.com",
              }),
            ),
            200,
            MessageEdited,
          );
          assert.deepStrictEqual(
            previewsOf(edited.message).map((preview) => [preview.state, preview.title ?? null]),
            [
              ["ready", "old"],
              ["loading", null],
            ],
          );
          assert.deepStrictEqual(site.fetched, [
            "https://old.example.com/",
            "https://new.example.com/",
          ]);
          const message = yield* shown(fetch, team, team.linus, general, sent.message.id);
          assert.deepStrictEqual(
            previewsOf(message).map((preview) => preview.title),
            ["old", "new"],
          );
        }),
      ),
    timeout,
  );

  it.effect(
    "counts each page read against the author in the room, and over the limit shows no preview",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          for (let index = 0; index <= linkPreviewPageLimit.limit; index += 1) {
            site.answers.set(
              `https://p${String(index)}.example.com/`,
              html(page(`<meta property="og:title" content="p${String(index)}">`)),
            );
          }
          const texts: Array<string> = [];
          for (let index = 0; index < linkPreviewPageLimit.limit; index += 3) {
            texts.push(
              [index, index + 1, index + 2]
                .filter((n) => n < linkPreviewPageLimit.limit)
                .map((n) => `p${String(n)}.example.com`)
                .join(" "),
            );
          }
          for (const text of texts) {
            yield* send(fetch, team, team.linus, general, text);
          }
          assert.strictEqual(site.fetched.length, linkPreviewPageLimit.limit);
          const over = yield* send(
            fetch,
            team,
            team.linus,
            general,
            `p${String(linkPreviewPageLimit.limit)}.example.com`,
          );
          assert.strictEqual(site.fetched.length, linkPreviewPageLimit.limit);
          assert.deepStrictEqual(
            previewsOf(yield* shown(fetch, team, team.linus, general, over.message.id)),
            [],
          );
          assert.isTrue(
            team.recordedRooms.linkPreviewAsks.every(
              (ask) => ask.userId === team.linus.user.id && ask.workspaceId === team.workspaceId,
            ),
          );
          // Someone else's limit is their own.
          const other = yield* send(
            fetch,
            team,
            team.ada,
            general,
            `p${String(linkPreviewPageLimit.limit)}.example.com`,
          );
          assert.strictEqual(
            previewsOf(yield* shown(fetch, team, team.ada, general, other.message.id))[0]?.title,
            `p${String(linkPreviewPageLimit.limit)}`,
          );
        }),
      ),
    timeout * 2,
  );

  it.effect(
    "serves only image kinds within the caps, and keeps the page's rows per workspace",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          const pictures: ReadonlyArray<readonly [string, () => Response]> = [
            [
              "svg",
              () =>
                new Response("<svg onload=alert(1)>", { headers: { "content-type": "image/png" } }),
            ],
            ["html", html("<html></html>", "image/png")],
            ["big", image(new Uint8Array(3 * 1024 * 1024).fill(1))],
            ["huge", image(png(20_000, 20_000))],
            ["fine", image(png(10, 10), "text/plain")],
          ];
          for (const [name, answer] of pictures) {
            site.answers.set(
              `https://${name}.example.com/`,
              html(
                page(
                  `<meta property="og:title" content="${name}"><meta property="og:image" content="https://${name}.example.com/p">`,
                ),
              ),
            );
            site.answers.set(`https://${name}.example.com/p`, answer);
          }
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          for (const [name] of pictures) {
            const sent = yield* send(
              fetch,
              team,
              team.linus,
              general,
              `https://${name}.example.com/`,
            );
            const answer = yield* fetch(
              linkPreviewPicturePath(team.workspaceId, general, sent.message.id, 0, "image"),
              { headers: bearer(team.linus.token) },
            );
            assert.strictEqual(answer.status, name === "fine" ? 200 : 404, name);
            if (name === "fine") {
              // The kind comes from the bytes, never the site's word.
              assert.strictEqual(answer.headers.get("content-type"), "image/png");
            }
          }
          const rows = yield* onDatabase(
            team.database,
            readLinkPreviewPagesForTests(team.workspaceId, ["https://fine.example.com/"]),
          );
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(rows[0]?.state, "ready");
          assert.isNull(rows[0]?.fetchingSince ?? null);
        }),
      ),
    timeout,
  );

  it.effect(
    "never logs a link, a title or a page's text",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(
            "https://zq-secret-host.example.com/zq-path",
            html(page('<meta property="og:title" content="zq-secret-title">')),
          );
          const logLines: Array<string> = [];
          const collectLogs = Logger.make((options) => {
            logLines.push(JSON.stringify(Logger.formatStructured.log(options)));
          });
          const failing: FakeSite = {
            ...site,
            fetch: (input, init) =>
              (input instanceof Request ? input.url : input.toString()).includes("zq-fails")
                ? Promise.reject(new Error("refused"))
                : site.fetch(input, init),
          };
          const previews = LinkPreviews.fromDatabase(team.database, {
            fetch: failing.fetch,
            resolve: site.resolve,
            publicOrigin: "http://localhost:1337",
          });
          // Sent where nothing reads pages, then read here with the logs
          // collected, and a room that fails when told.
          const fetch = team.fetch;
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(
            fetch,
            team,
            team.linus,
            general,
            "https://zq-secret-host.example.com/zq-path https://zq-fails.example.com/x",
          );
          const failingRooms = makeRecordingRooms({
            tell: () => Effect.die(new Error("zq-secret room failure")),
          }).rooms;
          yield* previews
            .readPages(
              {
                workspaceId: team.workspaceId,
                channelId: general,
                messageId: sent.message.id,
                authorUserId: team.linus.user.id,
                visibility: "public",
              },
              { ...failingRooms, admitLinkPreview: () => Effect.succeed(true) },
            )
            .pipe(Effect.provide(Logger.layer([collectLogs])));
          assert.include(site.fetched, "https://zq-secret-host.example.com/zq-path");
          assert.isAbove(logLines.length, 0);
          const everything = logLines.join("\n");
          for (const secret of ["zq-secret", "zq-path", "zq-fails", sent.message.id]) {
            assert.notInclude(everything, secret);
          }
        }),
      ),
    timeout,
  );
  it.effect(
    "reads a page again for a new message once its read expired, was lost, or gave none an hour ago",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          const titled = (title: string) =>
            html(page(`<meta property="og:title" content="${title}">`));
          site.answers.set("https://old.example.com/", titled("v1"));
          site.answers.set("https://lost.example.com/", titled("found"));
          // Nothing to show at first.
          site.answers.set("https://later.example.com/", html("<html><head></head></html>"));
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const reads = (url: string) => site.fetched.filter((fetched) => fetched === url).length;
          const titleOf = (id: string) =>
            Effect.map(
              shown(fetch, team, team.linus, general, id),
              (message) => previewsOf(message)[0]?.title,
            );

          // Expired: the next message reads it again, and every message of it shows the new read.
          const first = yield* send(fetch, team, team.linus, general, "old.example.com");
          site.answers.set("https://old.example.com/", titled("v2"));
          yield* send(fetch, team, team.linus, general, "again old.example.com");
          assert.strictEqual(reads("https://old.example.com/"), 1);
          yield* onDatabase(
            team.database,
            setLinkPreviewPageForTests(team.workspaceId, "https://old.example.com/", {
              expiresAt: new Date(Date.now() - 1000),
            }),
          );
          const third = yield* send(fetch, team, team.linus, general, "and old.example.com");
          assert.strictEqual(reads("https://old.example.com/"), 2);
          assert.strictEqual(yield* titleOf(third.message.id), "v2");
          assert.strictEqual(yield* titleOf(first.message.id), "v2");
          // A message already written is not read again when it is viewed.
          yield* titleOf(first.message.id);
          assert.strictEqual(reads("https://old.example.com/"), 2);

          // Lost: a read that never ended (the Worker stopped) is taken again.
          yield* send(fetch, team, team.linus, general, "lost.example.com");
          yield* onDatabase(
            team.database,
            setLinkPreviewPageForTests(team.workspaceId, "https://lost.example.com/", {
              state: "loading",
              fetchingSince: new Date(Date.now() - 120_000),
              expiresAt: null,
            }),
          );
          const lost = yield* send(fetch, team, team.linus, general, "lost.example.com again");
          assert.strictEqual(reads("https://lost.example.com/"), 2);
          assert.strictEqual(yield* titleOf(lost.message.id), "found");

          // None: not read again within its hour, then read again.
          const empty = yield* send(fetch, team, team.linus, general, "later.example.com");
          assert.deepStrictEqual(
            previewsOf(yield* shown(fetch, team, team.linus, general, empty.message.id)),
            [],
          );
          site.answers.set("https://later.example.com/", titled("now"));
          yield* send(fetch, team, team.linus, general, "later.example.com still");
          assert.strictEqual(reads("https://later.example.com/"), 1);
          yield* onDatabase(
            team.database,
            setLinkPreviewPageForTests(team.workspaceId, "https://later.example.com/", {
              expiresAt: new Date(Date.now() - 1000),
            }),
          );
          const retried = yield* send(fetch, team, team.linus, general, "later.example.com now");
          assert.strictEqual(reads("https://later.example.com/"), 2);
          assert.strictEqual(yield* titleOf(retried.message.id), "now");
        }),
      ),
    timeout,
  );

  it.effect(
    "counts a picture the cache misses against the reader, and serves none past the limit",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(
            "https://pic.example.com/",
            html(
              page(
                '<meta property="og:title" content="p"><meta property="og:image" content="/p.png">' +
                  '<link rel="icon" href="/favicon.ico"><link rel="icon" type="image/svg+xml" href="/i">',
              ),
            ),
          );
          site.answers.set("https://pic.example.com/p.png", image(png()));
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(fetch, team, team.linus, general, "pic.example.com");
          const message = yield* shown(fetch, team, team.ada, general, sent.message.id);
          // An ICO or SVG icon is never served, so none is offered.
          assert.isFalse(previewsOf(message)[0]?.hasIcon);
          const path = linkPreviewPicturePath(
            team.workspaceId,
            general,
            sent.message.id,
            0,
            "image",
          );
          assert.strictEqual((yield* fetch(path, { headers: bearer(team.ada.token) })).status, 200);
          assert.deepInclude(team.recordedRooms.linkPreviewAsks, {
            workspaceId: team.workspaceId,
            userId: team.ada.user.id,
            kind: "picture",
          });

          // A room that refuses Ada's pictures: nothing fetched, the one 404.
          const refusing = makeRecordingRooms({
            admitLinkPreview: (_workspaceId, _userId, kind) => Effect.succeed(kind === "page"),
          }).rooms;
          const limited = previewsFetch(team, site, refusing);
          const before = site.fetched.length;
          yield* expectJson(
            yield* limited(path, { headers: bearer(team.ada.token) }),
            404,
            FileNotFound,
          );
          assert.strictEqual(site.fetched.length, before);
        }),
      ),
    timeout,
  );

  it.effect("never previews a link in someone's notes, at a send or an edit", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const site = makeSite();
        site.answers.set(
          "https://a.example.com/",
          html(page('<meta property="og:title" content="A">')),
        );
        const fetch = previewsFetch(team, site);
        const list = yield* expectJson(
          yield* fetch(workspaceChannelsPath(team.workspaceId), {
            headers: bearer(team.linus.token),
          }),
          200,
          ChannelList,
        );
        const notes = list.conversations.find((entry) => entry.isNotes)?.id ?? "";
        assert.notStrictEqual(notes, "");
        const sent = yield* send(fetch, team, team.linus, notes, "keep https://a.example.com/");
        assert.deepStrictEqual(previewsOf(sent.message), []);
        const edited = yield* expectJson(
          yield* fetch(
            messagePath(team.workspaceId, notes, sent.message.id, { positions: true }),
            jsonRequest("PATCH", team.linus.token, { text: "now https://a.example.com/ again" }),
          ),
          200,
          MessageEdited,
        );
        assert.deepStrictEqual(previewsOf(edited.message), []);
        assert.deepStrictEqual(
          previewsOf(yield* shown(fetch, team, team.linus, notes, sent.message.id)),
          [],
        );
        assert.deepStrictEqual(site.fetched, []);
        assert.deepStrictEqual(team.recordedRooms.linkPreviewAsks, []);
      }),
    ),
  );

  it.effect(
    "never reads a one-time link or Zeke's own address, and reads http and https of a page once",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(
            "https://dup.example.com/x",
            html(page('<meta property="og:title" content="Dup">')),
          );
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(
            fetch,
            team,
            team.linus,
            general,
            "https://a.example.com/reset-password?token=abc https://b.example.com/x?code=1 " +
              "https://work.zeke.so/link-preview-pictures/x zeke.so " +
              // A doc's link, as an agent's message holds one.
              `[plan](https://work.zeke.so/workspaces/${team.workspaceId}/docs/${crypto.randomUUID()}) ` +
              "http://dup.example.com/x https://dup.example.com/x https://dup.example.com./x",
          );
          assert.deepStrictEqual(
            previewsOf(sent.message).map((preview) => preview.url),
            ["https://dup.example.com/x"],
          );
          assert.deepStrictEqual(site.fetched, ["https://dup.example.com/x"]);
          assert.strictEqual(
            previewsOf(yield* shown(fetch, team, team.linus, general, sent.message.id))[0]?.title,
            "Dup",
          );
        }),
      ),
  );

  it.effect(
    "counts a person's page reads across every workspace they are in",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          const limit = linkPreviewPageLimit.limit;
          for (let index = 0; index <= limit; index += 1) {
            site.answers.set(
              `https://q${String(index)}.example.com/`,
              html(page(`<meta property="og:title" content="q${String(index)}">`)),
            );
          }
          const fetch = previewsFetch(team, site);
          const general = yield* generalOf(team, fetch);
          for (let index = 0; index < limit; index += 3) {
            yield* send(
              fetch,
              team,
              team.linus,
              general,
              [index, index + 1, index + 2]
                .filter((n) => n < limit)
                .map((n) => `q${String(n)}.example.com`)
                .join(" "),
            );
          }
          assert.strictEqual(site.fetched.length, limit);
          // Another workspace of Linus's: a fresh window in its room, but not
          // across workspaces.
          const other = yield* expectJson(
            yield* fetch(workspacesPath, jsonRequest("POST", team.linus.token, { name: "Other" })),
            200,
            Workspace,
          );
          const otherChannels = yield* expectJson(
            yield* fetch(workspaceChannelsPath(other.id), { headers: bearer(team.linus.token) }),
            200,
            ChannelList,
          );
          const otherGeneral = otherChannels.channels[0]?.id ?? "";
          const over = yield* expectJson(
            yield* fetch(
              sendMessagePath(other.id, otherGeneral, { positions: true }),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: `q${String(limit)}.example.com`,
              }),
            ),
            200,
            MessageSent,
          );
          assert.strictEqual(site.fetched.length, limit);
          assert.deepInclude(team.recordedRooms.linkPreviewAsks, {
            workspaceId: other.id,
            userId: team.linus.user.id,
            kind: "page",
          });
          const page2 = yield* expectJson(
            yield* fetch(messagesByPositionPath(other.id, otherGeneral), {
              headers: bearer(team.linus.token),
            }),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            previewsOf(page2.messages.find((message) => message.id === over.message.id) ?? {}),
            [],
          );

          // The window ends, and the count starts again.
          yield* onDatabase(
            team.database,
            ageLinkPreviewUserReadsForTests(team.linus.user.id, "page", 301),
          );
          assert.isTrue(
            yield* onDatabase(
              team.database,
              admitLinkPreviewUserFetch(team.linus.user.id, "page", linkPreviewPageLimit),
            ),
          );
        }),
      ),
    timeout * 2,
  );

  it.effect(
    "counts a person's pictures across workspaces, and keys the cache under a host no request names",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(
            "https://pic.example.com/",
            html(
              page(
                '<meta property="og:title" content="p"><meta property="og:image" content="/p.png">',
              ),
            ),
          );
          site.answers.set("https://pic.example.com/p.png", image(png()));
          const keys: Array<string> = [];
          const cache: PictureCache = {
            match: (key) => {
              keys.push(key);
              return Promise.resolve(undefined);
            },
            put: (key) => {
              keys.push(key);
              return Promise.resolve();
            },
          };
          const fetch = previewsFetch(team, site, team.recordedRooms.rooms, cache);
          const general = yield* generalOf(team, fetch);
          const sent = yield* send(fetch, team, team.linus, general, "pic.example.com");
          const path = linkPreviewPicturePath(
            team.workspaceId,
            general,
            sent.message.id,
            0,
            "image",
          );
          assert.strictEqual((yield* fetch(path, { headers: bearer(team.ada.token) })).status, 200);
          assert.isAbove(keys.length, 0);
          for (const key of keys) {
            assert.isTrue(
              key.startsWith(`${pictureCacheOrigin}/link-preview-pictures/${team.workspaceId}/`),
            );
          }
          // Ada used up her pictures elsewhere: the room lets this one
          // through, the count across workspaces does not.
          for (let index = 0; index < linkPreviewPictureLimit.limit; index += 1) {
            yield* onDatabase(
              team.database,
              admitLinkPreviewUserFetch(team.ada.user.id, "picture", linkPreviewPictureLimit),
            );
          }
          const before = site.fetched.length;
          yield* expectJson(
            yield* fetch(path, { headers: bearer(team.ada.token) }),
            404,
            FileNotFound,
          );
          assert.strictEqual(site.fetched.length, before);
        }),
      ),
    timeout * 2,
  );

  it.effect(
    "the sweep removes expired pages no message links, keeps the rest, and prunes ended counts",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          for (const name of ["old", "fresh"]) {
            site.answers.set(
              `https://${name}.example.com/`,
              html(page(`<meta property="og:title" content="${name}">`)),
            );
          }
          const fetch = previewsFetch(team, site);
          const previews = previewsOver(team, site);
          const general = yield* generalOf(team, fetch);
          const old = yield* send(fetch, team, team.linus, general, "old.example.com");
          const fresh = yield* send(fetch, team, team.linus, general, "fresh.example.com");
          const urls = ["https://old.example.com/", "https://fresh.example.com/"];
          const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
          yield* onDatabase(
            team.database,
            setLinkPreviewPageForTests(team.workspaceId, urls[0]!, { expiresAt: twoDaysAgo }),
          );
          // Still linked: kept, and looked at.
          const first = yield* previews.sweep;
          assert.deepInclude(first, { pagesRemoved: 0, pagesKept: 1 });
          // Neither message links its page any more; only the expired row goes.
          for (const id of [old.message.id, fresh.message.id]) {
            const deleted = yield* fetch(messagePath(team.workspaceId, general, id), {
              method: "DELETE",
              headers: jsonHeaders(team.linus.token),
            });
            assert.strictEqual(deleted.status, 200, yield* bodyText(deleted));
          }
          const second = yield* previews.sweep;
          assert.deepInclude(second, { pagesRemoved: 1, pagesKept: 0 });
          const rows = yield* onDatabase(
            team.database,
            readLinkPreviewPagesForTests(team.workspaceId, urls),
          );
          assert.deepStrictEqual(
            rows.map((row) => row.url),
            ["https://fresh.example.com/"],
          );

          // A count whose window ended over an hour ago goes.
          yield* onDatabase(
            team.database,
            ageLinkPreviewUserReadsForTests(team.linus.user.id, "page", 2 * 60 * 60),
          );
          const third = yield* previews.sweep;
          assert.isAtLeast(third.countsRemoved, 1);
          assert.isFalse(
            yield* onDatabase(
              team.database,
              hasLinkPreviewUserReadsForTests(team.linus.user.id, "page"),
            ),
          );
        }),
      ),
  );
});
