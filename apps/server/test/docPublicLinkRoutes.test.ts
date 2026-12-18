import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import { commentMarkAttrKey, docYjsFragmentName } from "@zeke/doc-format";
import {
  DocActionNotAllowed,
  DocComment,
  docCommentsPath,
  DocDetails,
  docMakePrivatePath,
  DocNotFound,
  docPath,
  docPublicLinkPath,
  type InboxDocPublicLink,
  InboxItemRead,
  InboxMarkedAllRead,
  InboxPage,
  InvalidWorkspaceRequest,
  workspaceInboxMarkAllReadPath,
  workspaceInboxPath,
  workspaceInboxReadPath,
  WorkspaceNotFound,
} from "@zeke/shared";
import { isValidDocPublicLinkToken, publicDocStylePath } from "@zeke/shared/docRules";
import { Effect, Predicate } from "effect";
import * as Y from "yjs";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, detailsOf, get, remove, send, shared, user } from "./testDocRoutes.ts";
import {
  bodyText,
  expectJson,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * Doc public links through the routes, against the real local Postgres
 * with real sessions (see `testRoutes.ts`): Linus owns the doc, Ada may
 * edit it, Grace (an admin) may comment, Vic may only view, Mary (a guest)
 * has no entry, and Eve is outside the team. The public page is read with
 * no session at all. The doc rooms are recorded (`testDocRooms.ts`).
 */

const docTitle = `Launch <script>alert("t")</script> plan`;

/** Linus's doc, shared as the top of this file says, with Vic. */
const sharedDoc = (team: Team) =>
  Effect.gen(function* () {
    const vic = yield* team.signIn("Vic");
    yield* team.add(vic, "member");
    const doc = yield* createDoc(team, team.linus, { title: docTitle });
    yield* shared(team, team.linus, doc.id, user(team.ada), "edit");
    yield* shared(team, team.linus, doc.id, user(team.grace), "comment");
    yield* shared(team, team.linus, doc.id, user(vic), "view");
    team.recordedRooms.told.splice(0);
    return { docId: doc.id, vic };
  });

const setLink = (team: Team, session: TestSession, docId: string, body: unknown) =>
  send(team, session, "POST", docPublicLinkPath(team.workspaceId, docId), body);

const linkSet = (team: Team, session: TestSession, docId: string, enabled: boolean) =>
  Effect.flatMap(setLink(team, session, docId, { enabled }), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

/** The token of a doc's public link, from its whole address. */
const tokenOf = (details: DocDetails) => {
  const url = details.publicLink?.url;
  if (url === undefined) {
    throw new Error("The doc has no public link.");
  }
  const token = new URL(url).pathname.slice("/p/".length);
  assert.isTrue(isValidDocPublicLinkToken(token));
  return token;
};

/** The public page, fetched with no session, no cookie and no bearer. */
const publicPage = (team: Team, path: string) => team.fetch(path, {});

/** Who each `InboxChanged` the routes told since the last call named, sorted. */
const inboxTold = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter(
      (command): command is Extract<RoomCommand, { readonly kind: "InboxChanged" }> =>
        command.kind === "InboxChanged",
    )
    .map((command) => command.userId)
    .toSorted();

const linkItemsOf = (page: InboxPage) =>
  page.items.filter((item): item is InboxDocPublicLink =>
    Predicate.isTagged(item, "InboxDocPublicLink"),
  );

/** What a build that shows every doc item asks for. */
const allDocKinds = { includeDocs: true, includePublicDocLinks: true } as const;

const inbox = (
  team: Team,
  session: TestSession,
  kinds: { readonly includeDocs?: boolean; readonly includePublicDocLinks?: boolean } = allDocKinds,
) =>
  Effect.flatMap(get(team, session, workspaceInboxPath(team.workspaceId, kinds)), (a) =>
    expectJson(a, 200, InboxPage),
  );

const commentItemsOf = (page: InboxPage) =>
  page.items.filter((item) => Predicate.isTagged(item, "InboxDocComment"));

const markRead = (team: Team, session: TestSession, body: unknown) =>
  Effect.flatMap(
    team.fetch(workspaceInboxReadPath(team.workspaceId), jsonRequest("POST", session.token, body)),
    (answer) => expectJson(answer, 200, InboxItemRead),
  );

/**
 * A doc's whole Yjs state: a paragraph of `firstLine`, then one with a
 * comment over "Launch", a safe link and an unsafe one, and text that
 * looks like HTML.
 */
const liveState = (firstLine: string) => {
  const ydoc = new Y.Doc();
  const title = new Y.XmlElement("paragraph");
  const titleText = new Y.XmlText();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  ydoc.transact(() => {
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [title, paragraph]);
    title.setAttribute("blockId", "b-1");
    title.insert(0, [titleText]);
    titleText.insert(0, firstLine);
    paragraph.setAttribute("blockId", "b-2");
    paragraph.insert(0, [text]);
    text.insert(0, "Launch site evil <img src=x onerror=alert(1)>");
    text.format(0, 6, {
      [commentMarkAttrKey("c-secret-comment")]: { commentId: "c-secret-comment" },
    });
    text.format(7, 4, { link: { href: "https://fernhill.example/plan" } });
    text.format(12, 4, { link: { href: "javascript:alert(1)" } });
  });
  return Y.encodeStateAsUpdate(ydoc);
};

const expectNotFound = (response: Response) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, 404);
    assert.strictEqual(response.headers.get("cache-control"), "no-store");
    assert.strictEqual(response.headers.get("x-robots-tag"), "noindex, nofollow");
    return yield* bodyText(response);
  });

describe("doc public links, through the routes", () => {
  it.live(
    "lets the owner and editors turn the link on and off, never commenters, viewers or outsiders",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          for (const refused of [team.grace, vic]) {
            yield* expectJson(
              yield* setLink(team, refused, docId, { enabled: true }),
              403,
              DocActionNotAllowed,
            );
          }
          yield* expectJson(
            yield* setLink(team, team.mary, docId, { enabled: true }),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* setLink(team, team.eve, docId, { enabled: true }),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* setLink(team, team.linus, docId, { enabled: "yes" }),
            400,
            InvalidWorkspaceRequest,
          );

          const on = yield* linkSet(team, team.linus, docId, true);
          assert.isTrue(on.hasPublicLink);
          assert.strictEqual(on.publicLink?.enabledByUserId, team.linus.user.id);
          assert.strictEqual(on.publicLink?.enabledByName, "Linus");
          const token = tokenOf(on);
          assert.strictEqual(on.publicLink?.url, `http://localhost:1337/p/${token}`);

          // Viewers and commenters see that there is a link, never its address.
          for (const reader of [team.grace, vic]) {
            const details = yield* detailsOf(team, reader, docId);
            assert.isTrue(details.hasPublicLink);
            assert.isNull(details.publicLink);
          }
          assert.strictEqual(tokenOf(yield* detailsOf(team, team.ada, docId)), token);

          const off = yield* linkSet(team, team.ada, docId, false);
          assert.isFalse(off.hasPublicLink);
          assert.isNull(off.publicLink);
          yield* expectNotFound(yield* publicPage(team, `/p/${token}`));
        }),
      ),
    timeout,
  );

  it.live(
    "gives a new address each time, and an old one stays gone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const first = tokenOf(yield* linkSet(team, team.ada, docId, true));
          assert.strictEqual(tokenOf(yield* linkSet(team, team.linus, docId, true)), first);
          yield* linkSet(team, team.ada, docId, false);
          const second = tokenOf(yield* linkSet(team, team.ada, docId, true));
          assert.notStrictEqual(first, second);
          yield* expectNotFound(yield* publicPage(team, `/p/${first}`));
          assert.strictEqual((yield* publicPage(team, `/p/${second}`)).status, 200);
        }),
      ),
    timeout,
  );

  it.live(
    "shows the latest text with no session, and nothing of its owner, workspace, comments or ids",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          const token = tokenOf(yield* linkSet(team, team.ada, docId, true));
          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: 1,
            update: liveState("First words"),
            updatedAt: Date.now(),
            kind: "doc",
          });
          const answer = yield* publicPage(team, `/p/${token}`);
          assert.strictEqual(answer.status, 200);
          assert.strictEqual(answer.headers.get("content-type"), "text/html; charset=utf-8");
          assert.strictEqual(
            answer.headers.get("content-security-policy"),
            "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          );
          assert.strictEqual(answer.headers.get("x-content-type-options"), "nosniff");
          assert.strictEqual(answer.headers.get("referrer-policy"), "no-referrer");
          assert.strictEqual(answer.headers.get("cache-control"), "no-store");
          assert.strictEqual(answer.headers.get("x-robots-tag"), "noindex, nofollow");
          assert.isNull(answer.headers.get("set-cookie"));
          const html = yield* bodyText(answer);

          assert.include(
            html,
            "<title>Launch &lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt; plan</title>",
          );
          assert.include(html, '<h1 class="doc-title">Launch &lt;script&gt;');
          assert.include(html, "Read only · Updated just now");
          assert.include(
            html,
            '<a class="strip-report" href="mailto:founders@triadlabs.ai?subject=Report%20public%20page">Report this page</a>',
          );
          assert.include(html, '<article class="doc-body"><p>First words</p>');
          assert.include(
            html,
            '<a href="https://fernhill.example/plan" rel="noopener noreferrer nofollow" target="_blank">site</a>',
          );
          assert.include(html, "<p>Launch <a ");
          assert.include(html, "</a> evil &lt;img src=x onerror=alert(1)&gt;</p>");
          assert.notInclude(html, "javascript:");
          assert.notInclude(html, "<script");
          assert.notInclude(html, "<img");
          assert.notInclude(html, "c-secret-comment");
          assert.notInclude(html, "data-comment-id");
          for (const secret of [
            docId,
            team.workspaceId,
            team.linus.user.id,
            team.ada.user.id,
            "Linus",
            "Ada",
            "Grace",
            "Vic",
            vic.user.id,
            "Team",
            "Sign in",
            "sign-in",
          ]) {
            assert.notInclude(html, secret);
          }
          for (const value of answer.headers.values()) {
            assert.notInclude(value, docId);
            assert.notInclude(value, team.workspaceId);
          }

          // A later edit shows at once.
          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: 1,
            update: liveState("Second words"),
            updatedAt: Date.now() - 5 * 60_000,
            kind: "doc",
          });
          const later = yield* bodyText(yield* publicPage(team, `/p/${token}`));
          assert.include(later, "<p>Second words</p>");
          assert.notInclude(later, "First words");
          assert.include(later, "Updated 5 min ago");
        }),
      ),
    timeout,
  );

  it.live(
    "says when the doc was updated: just now, in minutes or hours within a day, else its date",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const token = tokenOf(yield* linkSet(team, team.linus, docId, true));
          const now = Date.now();
          const minute = 60_000;
          const hour = 60 * minute;
          for (const [updatedAt, label] of [
            [now - 20_000, "Updated just now"],
            [now - 1.5 * minute, "Updated 1 min ago"],
            [now - 5.5 * minute, "Updated 5 min ago"],
            [now - 1.5 * hour, "Updated 1 hour ago"],
            [now - 3.5 * hour, "Updated 3 hours ago"],
            [Date.UTC(2026, 0, 5, 12), "Updated Jan 5, 2026"],
          ] as const) {
            team.recordedDocRooms.snapshots.set(docId, {
              workspaceId: team.workspaceId,
              docId,
              formatVersion: 1,
              update: liveState("Words"),
              updatedAt,
              kind: "doc",
            });
            const html = yield* bodyText(yield* publicPage(team, `/p/${token}`));
            assert.include(html, `Read only · ${label}</span>`);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "shows the readable copy only when the room confirms it holds no copy, and a calm note for a newer format",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const token = tokenOf(yield* linkSet(team, team.linus, docId, true));
          const empty = yield* bodyText(yield* publicPage(team, `/p/${token}`));
          assert.include(empty, '<article class="doc-body"></article>');

          yield* onDatabase(
            team.database,
            projectDocBlocks({
              kind: "doc",
              workspaceId: team.workspaceId,
              docId,
              formatVersion: 1,
              blocks: [
                { blockId: "b-1", kind: "heading1", text: "Copied <b>title</b>" },
                { blockId: "b-2", kind: "bulletItem", text: "One" },
              ],
              editedAt: new Date(),
            }),
          );
          const copied = yield* bodyText(yield* publicPage(team, `/p/${token}`));
          assert.include(
            copied,
            "<h1>Copied &lt;b&gt;title&lt;/b&gt;</h1><ul><li><p>One</p></li></ul>",
          );

          // The readable copy lags and can keep text the owner deleted, so a
          // room that cannot be reached, or a copy it cannot read, never
          // falls back to it.
          team.recordedDocRooms.snapshots.set(docId, "unreachable");
          const unreachable = yield* publicPage(team, `/p/${token}`);
          assert.strictEqual(unreachable.status, 503);
          assert.strictEqual(unreachable.headers.get("cache-control"), "no-store");
          assert.notInclude(yield* bodyText(unreachable), "Copied");

          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: 1,
            update: new Uint8Array([255, 1, 2, 3, 250, 99]),
            updatedAt: Date.now(),
            kind: "doc",
          });
          const corrupt = yield* publicPage(team, `/p/${token}`);
          assert.strictEqual(corrupt.status, 503);
          assert.strictEqual(corrupt.headers.get("cache-control"), "no-store");
          assert.notInclude(yield* bodyText(corrupt), "Copied");

          team.recordedDocRooms.snapshots.delete(docId);
          const confirmedEmpty = yield* publicPage(team, `/p/${token}`);
          assert.strictEqual(confirmedEmpty.status, 200);
          assert.include(
            yield* bodyText(confirmedEmpty),
            "<h1>Copied &lt;b&gt;title&lt;/b&gt;</h1>",
          );

          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: 99,
            update: liveState("Future"),
            updatedAt: Date.now(),
            kind: "doc",
          });
          const newer = yield* bodyText(yield* publicPage(team, `/p/${token}`));
          assert.include(newer, "This document uses a newer format and cannot be shown here.");
          assert.notInclude(newer, "Future");
        }),
      ),
    timeout,
  );

  it.live(
    "answers one identical 404 for every address that shows no doc",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const neverLinked = yield* createDoc(team, team.linus, { title: "Private" });
          const disabled = tokenOf(yield* linkSet(team, team.ada, docId, true));
          yield* linkSet(team, team.ada, docId, false);

          const privated = tokenOf(yield* linkSet(team, team.ada, docId, true));
          yield* send(team, team.linus, "POST", docMakePrivatePath(team.workspaceId, docId));

          const other = yield* createDoc(team, team.linus, { title: "Doomed" });
          const deleted = tokenOf(yield* linkSet(team, team.linus, other.id, true));
          yield* remove(team, team.linus, docPath(team.workspaceId, other.id));

          const bodies = new Set<string>();
          for (const path of [
            `/p/${disabled}`,
            `/p/${privated}`,
            `/p/${deleted}`,
            "/p/AAAAAAAAAAAAAAAAAAAAAA",
            `/p/${neverLinked.id}`,
            "/p/not-a-token",
            "/p/",
            `/p/${disabled}/extra`,
          ]) {
            bodies.add(yield* expectNotFound(yield* publicPage(team, path)));
          }
          assert.deepStrictEqual([...bodies], ["Not found"]);
        }),
      ),
    timeout,
  );

  it.live(
    "serves the page's stylesheet with no session",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const answer = yield* publicPage(team, publicDocStylePath);
          assert.strictEqual(answer.status, 200);
          assert.strictEqual(answer.headers.get("content-type"), "text/css; charset=utf-8");
          assert.strictEqual(answer.headers.get("x-content-type-options"), "nosniff");
          const css = yield* bodyText(answer);
          assert.include(css, "max-width: 744px");
          assert.include(css, "padding: 56px 32px 96px");
          assert.include(css, "height: 44px");
        }),
      ),
    timeout,
  );
});

describe("doc public links in the owner's Inbox, through the routes", () => {
  it.live(
    "tells the owner when an editor turns the link on or off, lists the item with includePublicDocLinks only, and marks it read",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          yield* linkSet(team, team.ada, docId, true);
          assert.deepStrictEqual(inboxTold(team), [team.linus.user.id]);

          const page = yield* inbox(team, team.linus);
          const [item, ...rest] = linkItemsOf(page);
          assert.deepStrictEqual(rest, []);
          assert.strictEqual(item?.docId, docId);
          assert.strictEqual(item?.docTitle, docTitle);
          assert.strictEqual(item?.itemKey, `doc_public_link:${docId}`);
          assert.isTrue(item?.isUnread);
          assert.isTrue(Predicate.isTagged(item?.enabledBy, "Person"));
          assert.strictEqual(item?.enabledBy.userId, team.ada.user.id);
          assert.strictEqual(page.unreadCount, 1);

          for (const kinds of [{}, { includeDocs: true }]) {
            const older = yield* inbox(team, team.linus, kinds);
            assert.deepStrictEqual(linkItemsOf(older), []);
            assert.strictEqual(older.unreadCount, 0);
          }
          assert.deepStrictEqual(linkItemsOf(yield* inbox(team, team.ada)), []);

          // Only the owner may mark it read.
          for (const refused of [team.ada, vic]) {
            const answer = yield* team.fetch(
              workspaceInboxReadPath(team.workspaceId),
              jsonRequest("POST", refused.token, { kind: "doc_public_link", docId }),
            );
            yield* expectJson(answer, 404, DocNotFound);
          }
          const read = yield* expectJson(
            yield* team.fetch(
              workspaceInboxReadPath(team.workspaceId),
              jsonRequest("POST", team.linus.token, { kind: "doc_public_link", docId }),
            ),
            200,
            InboxItemRead,
          );
          assert.deepStrictEqual(read, {
            _tag: "InboxItemRead",
            kind: "doc_public_link",
            docId,
            unreadCount: 0,
          });
          assert.deepStrictEqual(inboxTold(team), [team.linus.user.id]);
          assert.isFalse(linkItemsOf(yield* inbox(team, team.linus))[0]?.isUnread);

          yield* linkSet(team, team.ada, docId, false);
          assert.deepStrictEqual(inboxTold(team), [team.linus.user.id]);
          assert.deepStrictEqual(linkItemsOf(yield* inbox(team, team.linus)), []);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps doc public links from a build that asks for doc comments only, and counts each kind only when asked",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          yield* linkSet(team, team.ada, docId, true);
          const created = yield* expectJson(
            yield* send(team, team.ada, "POST", docCommentsPath(team.workspaceId, docId), {
              body: "Is March final?",
              quote: "",
            }),
            200,
            DocComment,
          );

          // A build from before doc public links: doc comments, never a link item or its count.
          const commentsOnly = yield* inbox(team, team.linus, { includeDocs: true });
          assert.strictEqual(commentItemsOf(commentsOnly).length, 1);
          assert.deepStrictEqual(linkItemsOf(commentsOnly), []);
          assert.strictEqual(commentsOnly.unreadCount, 1);
          const both = yield* inbox(team, team.linus);
          assert.strictEqual(commentItemsOf(both).length, 1);
          assert.strictEqual(linkItemsOf(both).length, 1);
          assert.strictEqual(both.unreadCount, 2);
          const linksOnly = yield* inbox(team, team.linus, { includePublicDocLinks: true });
          assert.deepStrictEqual(commentItemsOf(linksOnly), []);
          assert.strictEqual(linkItemsOf(linksOnly).length, 1);
          assert.strictEqual(linksOnly.unreadCount, 1);

          const base = workspaceInboxPath(team.workspaceId);
          for (const query of [
            "includePublicDocLinks=true",
            "includePublicDocLinks=0",
            "includePublicDocLinks=",
            "includePublicDocLinks=1&includePublicDocLinks=1",
            "includeDocs=1&includePublicDocLinks=1&includePublicDocLinks=1",
          ]) {
            yield* expectJson(
              yield* get(team, team.linus, `${base}?${query}`),
              400,
              InvalidWorkspaceRequest,
            );
            yield* expectJson(
              yield* send(
                team,
                team.linus,
                "POST",
                `${workspaceInboxMarkAllReadPath(team.workspaceId)}?${query}`,
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }

          // Marking a doc comment read counts the link only when asked.
          const commentRead = { kind: "doc_comment", docId, commentId: created.id };
          assert.strictEqual((yield* markRead(team, team.linus, commentRead)).unreadCount, 0);
          assert.strictEqual(
            (yield* markRead(team, team.linus, { ...commentRead, includePublicDocLinks: true }))
              .unreadCount,
            1,
          );
          assert.strictEqual((yield* inbox(team, team.linus)).unreadCount, 1);
          assert.strictEqual(
            (yield* inbox(team, team.linus, { includeDocs: true })).unreadCount,
            0,
          );

          // Marking the link read answers the same count as the page that showed it.
          assert.strictEqual(
            (yield* markRead(team, team.linus, {
              kind: "doc_public_link",
              docId,
              includeDocs: true,
            })).unreadCount,
            0,
          );
          assert.strictEqual((yield* inbox(team, team.linus)).unreadCount, 0);

          // Turned on again, the link is unread again; "Mark all as read" agrees with the page.
          yield* linkSet(team, team.ada, docId, false);
          yield* linkSet(team, team.ada, docId, true);
          assert.strictEqual((yield* inbox(team, team.linus)).unreadCount, 1);
          const markedAll = yield* expectJson(
            yield* send(
              team,
              team.linus,
              "POST",
              workspaceInboxMarkAllReadPath(team.workspaceId, allDocKinds),
            ),
            200,
            InboxMarkedAllRead,
          );
          assert.strictEqual(markedAll.unreadCount, 0);
          assert.strictEqual((yield* inbox(team, team.linus)).unreadCount, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "tells nobody's Inbox when the owner turns the link on",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          yield* linkSet(team, team.linus, docId, true);
          yield* linkSet(team, team.linus, docId, false);
          assert.deepStrictEqual(inboxTold(team), []);
          assert.deepStrictEqual(linkItemsOf(yield* inbox(team, team.linus)), []);
        }),
      ),
    timeout,
  );

  it.live(
    "tells the owner when Move to Private or deleting the doc takes an editor's link away",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          yield* linkSet(team, team.ada, docId, true);
          inboxTold(team);
          yield* send(team, team.linus, "POST", docMakePrivatePath(team.workspaceId, docId));
          assert.deepStrictEqual(inboxTold(team), [team.linus.user.id]);
          assert.deepStrictEqual(linkItemsOf(yield* inbox(team, team.linus)), []);

          yield* shared(team, team.linus, docId, user(team.ada), "edit");
          yield* linkSet(team, team.ada, docId, true);
          inboxTold(team);
          const deleted = yield* remove(team, team.linus, docPath(team.workspaceId, docId));
          assert.strictEqual(deleted.status, 200);
          assert.deepStrictEqual(inboxTold(team), [team.linus.user.id]);
          assert.deepStrictEqual(linkItemsOf(yield* inbox(team, team.linus)), []);
        }),
      ),
    timeout,
  );
});
