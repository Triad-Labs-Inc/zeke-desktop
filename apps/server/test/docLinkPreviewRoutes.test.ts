import { assert, describe, it } from "@effect/vitest";
import { admitLinkPreviewUserFetch, findWorkspaceMember, setWorkspaceLinkPreviews } from "@zeke/db";
import { readLinkPreviewPagesForTests } from "@zeke/db/testing";
import { docYjsFragmentName } from "@zeke/doc-format";
import {
  DocActionNotAllowed,
  DocDetails,
  DocLinkPreviewList,
  DocLinkPreviewNotFound,
  docLinkPreviewPicturePath,
  DocLinkPreviewResolved,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  DocNotFound,
  docPath,
  docPublicLinkPath,
  InvalidWorkspaceRequest,
  publicDocLinkPreviewPicturePath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { docMediaFormatVersion, docStartFormatVersion } from "@zeke/shared/docRules";
import { Effect } from "effect";
import * as Y from "yjs";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { linkPreviewPageLimit } from "../src/live/windowLimits.ts";
import type { PictureCache } from "../src/pictureCache.ts";
import { makeTestFetch, type TestSession } from "./testBetterAuth.ts";
import { createDoc, send, shared, user } from "./testDocRoutes.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";
import { withAllKinds } from "./testSpaceRoutes.ts";

/**
 * A doc's link previews through the routes, against the real local
 * Postgres with real sessions (see `testRoutes.ts`), and a stand-in for
 * the web that answers only what the test gives it: no test reaches the
 * network. Linus owns the doc, Ada may edit it, Vic may only view it,
 * Mary (a guest) has no entry, and Eve is outside the team.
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

const page = (head: string) => () =>
  new Response(`<!doctype html><html><head>${head}</head><body>Not read</body></html>`, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });

const image = (bytes: Uint8Array) => () =>
  new Response(bytes.slice(), { status: 200, headers: { "content-type": "image/png" } });

/** A picture cache in memory, as Cloudflare's would keep what was put. */
const makeCache = () => {
  const entries = new Map<string, Response>();
  const cache: PictureCache = {
    match: (key) => Promise.resolve(entries.get(key)?.clone()),
    put: (key, response) => {
      entries.set(key, response);
      return Promise.resolve();
    },
  };
  return { cache, entries };
};

/** The team's routes with a `LinkPreviews` over `site`. */
const previewsFetch = (team: Team, site: FakeSite, cache: PictureCache) =>
  makeTestFetch(team.auth, {
    workspaces: team.workspaces,
    members: team.members,
    docs: team.docs,
    docMedia: team.docMedia,
    docRooms: team.recordedDocRooms.docRooms,
    rooms: team.recordedRooms.rooms,
    linkPreviews: LinkPreviews.fromDatabase(team.database, {
      fetch: site.fetch,
      resolve: site.resolve,
      publicOrigin: "http://localhost:1337",
      cache,
    }),
  });

type Fetch = ReturnType<typeof previewsFetch>;

const resolve = (fetch: Fetch, team: Team, session: TestSession, docId: string, body: unknown) =>
  fetch(
    docLinkPreviewsResolvePath(team.workspaceId, docId),
    jsonRequest("POST", session.token, body),
  );

const resolved = (fetch: Fetch, team: Team, session: TestSession, docId: string, url: string) =>
  Effect.flatMap(resolve(fetch, team, session, docId, { url }), (answer) =>
    expectJson(answer, 200, DocLinkPreviewResolved),
  );

/** Linus's doc, shared with Ada (edit) and Vic (view). */
const sharedDoc = (team: Team) =>
  Effect.gen(function* () {
    const vic = yield* team.signIn("Vic");
    yield* team.add(vic, "member");
    const doc = yield* createDoc(team, team.linus, { title: "Reading list" });
    yield* shared(team, team.linus, doc.id, user(team.ada), "edit");
    yield* shared(team, team.linus, doc.id, user(vic), "view");
    return { docId: doc.id, vic };
  });

const story = "https://news.example.com/story";

const storyPage = page(
  `<meta property="og:title" content="A &amp; B story"><meta property="og:description" content="Two lines">` +
    `<meta property="og:site_name" content="News"><meta property="og:image" content="/pic.png">` +
    `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">` +
    `<link rel="icon" href="/favicon.png">`,
);

/** A whole Yjs state holding one preview block of `url`. */
const previewState = (url: string) => {
  const ydoc = new Y.Doc();
  const preview = new Y.XmlElement("docLinkPreview");
  ydoc.transact(() => {
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [preview]);
    preview.setAttribute("url", url);
    preview.setAttribute("blockId", "b-preview");
  });
  return Y.encodeStateAsUpdate(ydoc);
};

describe("doc link preview routes", () => {
  it.live(
    "lets an editor resolve a link: read once, listed on the doc, its format raised, its pictures served",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          site.answers.set("https://news.example.com/pic.png", image(png(1200, 630)));
          site.answers.set("https://news.example.com/favicon.png", image(png(16, 16)));
          const { cache } = makeCache();
          const fetch = previewsFetch(team, site, cache);
          const { docId, vic } = yield* sharedDoc(team);

          // The link as written: `http:` and a trailing dot are one page.
          const first = yield* resolved(
            fetch,
            team,
            team.ada,
            docId,
            "http://news.example.com./story",
          );
          assert.strictEqual(first.formatVersion, docMediaFormatVersion);
          assert.deepStrictEqual(
            { ...first.preview, pageId: "" },
            {
              pageId: "",
              url: story,
              state: "ready",
              siteName: "News",
              title: "A & B story",
              description: "Two lines",
              hasImage: true,
              hasIcon: true,
              imageWidth: 1200,
              imageHeight: 630,
            },
          );
          assert.deepStrictEqual(site.fetched, [story]);
          assert.deepStrictEqual(team.recordedDocRooms.formatChanges, [
            { workspaceId: team.workspaceId, docId, formatVersion: docMediaFormatVersion },
          ]);

          // Again, by another editor: the workspace's read holds, nothing fetched.
          const again = yield* resolved(fetch, team, team.linus, docId, story);
          assert.strictEqual(again.preview.pageId, first.preview.pageId);
          assert.deepStrictEqual(site.fetched, [story]);
          // Every resolve tells the room again before answering (`tellDocFormatRaised`).
          assert.strictEqual(team.recordedDocRooms.formatChanges.length, 2);

          for (const reader of [team.ada, vic]) {
            const picture = yield* fetch(
              docLinkPreviewPicturePath(team.workspaceId, docId, first.preview.pageId, "image"),
              { headers: bearer(reader.token) },
            );
            assert.strictEqual(picture.status, 200);
            assert.strictEqual(picture.headers.get("content-type"), "image/png");
            assert.strictEqual(picture.headers.get("x-content-type-options"), "nosniff");
          }
          const icon = yield* fetch(
            docLinkPreviewPicturePath(team.workspaceId, docId, first.preview.pageId, "icon"),
            { headers: bearer(vic.token) },
          );
          assert.strictEqual(icon.status, 200);
          // Fetched once, then kept in the cache for every later reader.
          assert.deepStrictEqual(site.fetched, [
            story,
            "https://news.example.com/pic.png",
            "https://news.example.com/favicon.png",
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses viewers, outsiders, links that get no preview, and private addresses",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set("https://intranet.example.com/", storyPage);
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId, vic } = yield* sharedDoc(team);

          yield* expectJson(
            yield* resolve(fetch, team, vic, docId, { url: story }),
            403,
            DocActionNotAllowed,
          );
          // A viewer is refused before the request body is read or parsed.
          const viewerMalformed = yield* fetch(
            docLinkPreviewsResolvePath(team.workspaceId, docId),
            {
              method: "POST",
              headers: { ...bearer(vic.token), "content-type": "application/json" },
              body: "{not json",
            },
          );
          yield* expectJson(viewerMalformed, 403, DocActionNotAllowed);
          yield* expectJson(
            yield* resolve(fetch, team, team.mary, docId, { url: story }),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* resolve(fetch, team, team.eve, docId, { url: story }),
            404,
            WorkspaceNotFound,
          );
          for (const url of [
            "javascript:alert(1)",
            "http://localhost/",
            "http://127.0.0.1/",
            "https://work.zeke.so/",
            "https://example.com/reset-password?token=abc",
          ]) {
            yield* expectJson(
              yield* resolve(fetch, team, team.ada, docId, { url }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* resolve(fetch, team, team.ada, docId, { link: story }),
            400,
            InvalidWorkspaceRequest,
          );
          // The CSRF rule: a JSON body says so.
          const plain = yield* fetch(docLinkPreviewsResolvePath(team.workspaceId, docId), {
            method: "POST",
            headers: { ...bearer(team.ada.token), "content-type": "text/plain" },
            body: JSON.stringify({ url: story }),
          });
          assert.strictEqual(plain.status, 400);

          // A name that resolves to a private address is never fetched.
          site.privateHosts.add("intranet.example.com");
          const intranet = yield* resolved(
            fetch,
            team,
            team.ada,
            docId,
            "https://intranet.example.com/",
          );
          assert.strictEqual(intranet.preview.state, "none");
          assert.isFalse(intranet.preview.hasImage);
          assert.deepStrictEqual(site.fetched, []);
        }),
      ),
    timeout,
  );

  it.live(
    "reads nothing while the workspace shows no link previews",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId } = yield* sharedDoc(team);
          yield* onDatabase(
            team.database,
            Effect.flatMap(
              findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
              (owner) => setWorkspaceLinkPreviews(owner, false),
            ),
          );
          yield* expectJson(
            yield* resolve(fetch, team, team.ada, docId, { url: story }),
            404,
            DocLinkPreviewNotFound,
          );
          assert.deepStrictEqual(site.fetched, []);
          assert.deepStrictEqual(
            yield* onDatabase(
              team.database,
              readLinkPreviewPagesForTests(team.workspaceId, [story]),
            ),
            [],
          );
          assert.deepStrictEqual(team.recordedDocRooms.formatChanges, []);
        }),
      ),
    timeout,
  );

  it.live(
    "lists no preview on a deck or workbook, fetching nothing and leaving its format",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          const fetch = previewsFetch(team, site, makeCache().cache);
          for (const kind of ["slides", "sheets"] as const) {
            const doc = yield* createDoc(team, team.linus, { title: "Plan", kind });
            // Asked as an app that opens every kind, so the doc itself is found.
            yield* expectJson(
              yield* fetch(
                withAllKinds(docLinkPreviewsResolvePath(team.workspaceId, doc.id)),
                jsonRequest("POST", team.linus.token, { url: story }),
              ),
              404,
              DocLinkPreviewNotFound,
            );
            const details = yield* expectJson(
              yield* fetch(withAllKinds(docPath(team.workspaceId, doc.id)), {
                headers: bearer(team.linus.token),
              }),
              200,
              DocDetails,
            );
            assert.strictEqual(details.formatVersion, docStartFormatVersion);
          }
          assert.deepStrictEqual(site.fetched, []);
          assert.deepStrictEqual(team.recordedDocRooms.formatChanges, []);
        }),
      ),
    timeout,
  );

  it.live(
    "reads no page past the editor's limit, and answers the one 404 for a page never read",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId } = yield* sharedDoc(team);
          for (let index = 0; index < linkPreviewPageLimit.limit; index += 1) {
            yield* onDatabase(
              team.database,
              admitLinkPreviewUserFetch(team.ada.user.id, "page", linkPreviewPageLimit),
            );
          }
          yield* expectJson(
            yield* resolve(fetch, team, team.ada, docId, { url: story }),
            404,
            DocLinkPreviewNotFound,
          );
          assert.deepStrictEqual(site.fetched, []);
          // Another editor's read lists it; Ada then gets the workspace's read.
          const read = yield* resolved(fetch, team, team.linus, docId, story);
          assert.strictEqual(read.preview.state, "ready");
          const again = yield* resolved(fetch, team, team.ada, docId, story);
          assert.strictEqual(again.preview.pageId, read.preview.pageId);
          assert.deepStrictEqual(site.fetched, [story]);
        }),
      ),
    timeout,
  );

  it.live(
    "serves a page's pictures only through a doc that lists it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          site.answers.set("https://news.example.com/pic.png", image(png()));
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId } = yield* sharedDoc(team);
          const listed = yield* resolved(fetch, team, team.ada, docId, story);
          const other = yield* createDoc(team, team.ada, { title: "Unlisted" });
          for (const path of [
            docLinkPreviewPicturePath(team.workspaceId, other.id, listed.preview.pageId, "image"),
            docLinkPreviewPicturePath(team.workspaceId, docId, crypto.randomUUID(), "image"),
            docLinkPreviewPicturePath(team.workspaceId, docId, "not-a-uuid", "icon"),
          ]) {
            yield* expectJson(
              yield* fetch(path, { headers: bearer(team.ada.token) }),
              404,
              DocLinkPreviewNotFound,
            );
          }
          // The page has no icon.
          yield* expectJson(
            yield* fetch(
              docLinkPreviewPicturePath(team.workspaceId, docId, listed.preview.pageId, "icon"),
              { headers: bearer(team.ada.token) },
            ),
            404,
            DocLinkPreviewNotFound,
          );
          yield* expectJson(
            yield* fetch(
              docLinkPreviewPicturePath(team.workspaceId, docId, listed.preview.pageId, "image"),
              { headers: bearer(team.mary.token) },
            ),
            404,
            DocNotFound,
          );
        }),
      ),
    timeout,
  );
});

/** `GET` the doc's list of link previews as `session`. */
const list = (fetch: Fetch, team: Team, session: TestSession, docId: string) =>
  fetch(docLinkPreviewsPath(team.workspaceId, docId), { headers: bearer(session.token) });

describe("a doc's list of link previews", () => {
  it.live(
    "answers every listed page to viewers, commenters and editors, and reads no page",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          site.answers.set("https://alder.example.com/", page(`<title>Alder</title>`));
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId, vic } = yield* sharedDoc(team);
          const cam = yield* team.signIn("Cam");
          yield* team.add(cam, "member");
          yield* shared(team, team.linus, docId, user(cam), "comment");

          const empty = yield* expectJson(
            yield* list(fetch, team, vic, docId),
            200,
            DocLinkPreviewList,
          );
          assert.deepStrictEqual(empty.previews, []);

          const first = yield* resolved(fetch, team, team.ada, docId, story);
          const second = yield* resolved(
            fetch,
            team,
            team.ada,
            docId,
            "https://alder.example.com/",
          );
          const fetched = [...site.fetched];
          for (const reader of [team.linus, team.ada, cam, vic]) {
            const answer = yield* list(fetch, team, reader, docId);
            assert.strictEqual(answer.headers.get("cache-control"), "no-store");
            const listed = yield* expectJson(answer, 200, DocLinkPreviewList);
            // By link, never the pictures' addresses on the other site.
            assert.deepStrictEqual(listed.previews, [second.preview, first.preview]);
          }
          assert.notInclude(
            yield* bodyText(yield* list(fetch, team, vic, docId)),
            "news.example.com/pic.png",
          );
          assert.deepStrictEqual(site.fetched, fetched);
          // A list is read only: no `POST`, no other segment.
          const posted = yield* fetch(
            docLinkPreviewsPath(team.workspaceId, docId),
            jsonRequest("POST", team.ada.token, {}),
          );
          assert.strictEqual(posted.status, 404);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps each doc's list to itself, and refuses whoever may not open the doc",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId } = yield* sharedDoc(team);
          yield* resolved(fetch, team, team.ada, docId, story);
          const other = yield* createDoc(team, team.ada, { title: "Unlisted" });
          const otherList = yield* expectJson(
            yield* list(fetch, team, team.ada, other.id),
            200,
            DocLinkPreviewList,
          );
          assert.deepStrictEqual(otherList.previews, []);
          yield* expectJson(yield* list(fetch, team, team.mary, docId), 404, DocNotFound);
          yield* expectJson(yield* list(fetch, team, team.eve, docId), 404, WorkspaceNotFound);
          yield* expectJson(
            yield* list(fetch, team, team.ada, crypto.randomUUID()),
            404,
            DocNotFound,
          );
          const signedOut = yield* fetch(docLinkPreviewsPath(team.workspaceId, docId), {});
          assert.strictEqual(signedOut.status, 401);
        }),
      ),
    timeout,
  );

  it.live(
    "answers an empty list while the workspace shows no link previews",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId, vic } = yield* sharedDoc(team);
          const listed = yield* resolved(fetch, team, team.ada, docId, story);
          const switchTo = (on: boolean) =>
            onDatabase(
              team.database,
              Effect.flatMap(
                findWorkspaceMember({ workspaceId: team.workspaceId, userId: team.ada.user.id }),
                (owner) => setWorkspaceLinkPreviews(owner, on),
              ),
            );
          yield* switchTo(false);
          for (const reader of [team.ada, vic]) {
            const off = yield* expectJson(
              yield* list(fetch, team, reader, docId),
              200,
              DocLinkPreviewList,
            );
            assert.deepStrictEqual(off.previews, []);
          }
          yield* switchTo(true);
          const on = yield* expectJson(
            yield* list(fetch, team, vic, docId),
            200,
            DocLinkPreviewList,
          );
          assert.deepStrictEqual(on.previews, [listed.preview]);
        }),
      ),
    timeout,
  );
});

describe("doc link previews on the public page", () => {
  it.live(
    "draws a cached card with no dismiss button, and serves its pictures from the cache only",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          site.answers.set(story, storyPage);
          site.answers.set("https://news.example.com/pic.png", image(png(1200, 630)));
          site.answers.set("https://news.example.com/favicon.png", image(png(16, 16)));
          const { cache } = makeCache();
          const fetch = previewsFetch(team, site, cache);
          const { docId } = yield* sharedDoc(team);
          const listed = yield* resolved(fetch, team, team.ada, docId, story);
          const details = yield* expectJson(
            yield* send(team, team.linus, "POST", docPublicLinkPath(team.workspaceId, docId), {
              enabled: true,
            }),
            200,
            DocDetails,
          );
          const token = new URL(details.publicLink?.url ?? "http://x/p/").pathname.slice(3);
          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: docMediaFormatVersion,
            update: previewState(story),
            updatedAt: Date.now(),
            kind: "doc",
          });

          const html = yield* bodyText(yield* fetch(`/p/${token}`, {}));
          const imagePath = publicDocLinkPreviewPicturePath(token, listed.preview.pageId, "image");
          const iconPath = publicDocLinkPreviewPicturePath(token, listed.preview.pageId, "icon");
          assert.include(html, `<a class="doc-link-preview" href="${story}"`);
          assert.include(html, `<span class="doc-link-preview-title">A &amp; B story</span>`);
          assert.include(html, `src="${imagePath}"`);
          assert.include(html, `src="${iconPath}"`);
          assert.notInclude(html, "×");
          assert.notInclude(html, "news.example.com/pic.png");
          assert.deepStrictEqual(site.fetched, [story]);

          // Nobody fetched the pictures yet: an anonymous visitor never makes the server.
          for (const path of [imagePath, iconPath]) {
            const missed = yield* fetch(path, {});
            assert.strictEqual(missed.status, 404);
            assert.strictEqual(missed.headers.get("x-robots-tag"), "noindex, nofollow");
          }
          assert.deepStrictEqual(site.fetched, [story]);

          // A reader of the doc fetched it: the public page now serves it from the cache.
          const read = yield* fetch(
            docLinkPreviewPicturePath(team.workspaceId, docId, listed.preview.pageId, "image"),
            { headers: bearer(team.ada.token) },
          );
          assert.strictEqual(read.status, 200);
          const served = yield* fetch(imagePath, {});
          assert.strictEqual(served.status, 200);
          assert.strictEqual(served.headers.get("content-type"), "image/png");
          assert.strictEqual(served.headers.get("cache-control"), "no-store");
          assert.strictEqual(served.headers.get("x-content-type-options"), "nosniff");
          assert.deepStrictEqual(site.fetched, [story, "https://news.example.com/pic.png"]);

          // Another doc's page, through this doc's token: the one 404.
          const other = yield* createDoc(team, team.ada, { title: "Other" });
          site.answers.set("https://other.example.com/", storyPage);
          const otherListed = yield* resolved(
            fetch,
            team,
            team.ada,
            other.id,
            "https://other.example.com/",
          );
          const elsewhere = yield* fetch(
            publicDocLinkPreviewPicturePath(token, otherListed.preview.pageId, "image"),
            {},
          );
          assert.strictEqual(elsewhere.status, 404);
          const badPicture = yield* fetch(
            `/p/${token}/link-previews/${listed.preview.pageId}/logo`,
            {},
          );
          assert.strictEqual(badPicture.status, 404);
        }),
      ),
    timeout,
  );

  it.live(
    "falls back to a plain link for a preview the doc does not list",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const site = makeSite();
          const fetch = previewsFetch(team, site, makeCache().cache);
          const { docId } = yield* sharedDoc(team);
          const details = yield* expectJson(
            yield* send(team, team.linus, "POST", docPublicLinkPath(team.workspaceId, docId), {
              enabled: true,
            }),
            200,
            DocDetails,
          );
          const token = new URL(details.publicLink?.url ?? "http://x/p/").pathname.slice(3);
          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: docMediaFormatVersion,
            update: previewState("https://unlisted.example.com/"),
            updatedAt: Date.now(),
            kind: "doc",
          });
          const html = yield* bodyText(yield* fetch(`/p/${token}`, {}));
          assert.include(
            html,
            `<p class="doc-link-preview-plain"><a href="https://unlisted.example.com/" rel="noopener noreferrer nofollow" target="_blank">https://unlisted.example.com/</a></p>`,
          );
          assert.deepStrictEqual(site.fetched, []);
        }),
      ),
    timeout,
  );
});
