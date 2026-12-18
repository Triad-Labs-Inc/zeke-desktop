import { assert, describe, it } from "@effect/vitest";
import { docMaxLinkPreviewsPerDoc } from "@zeke/shared/docLinkPreviewRules";
import type { DocKind } from "@zeke/shared/docRules";
import { docMediaFormatVersion, docStartFormatVersion } from "@zeke/shared/docRules";
import { sql } from "drizzle-orm";
import { Effect, Result } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  attachDocLinkPreview,
  claimLinkPreviewPages,
  copyDocLinkPreviews,
  createDoc,
  createWorkspace,
  deleteDoc,
  DocLinkPreviewLimitReached,
  DocLinkPreviewNotFound,
  DocRoleNotAllowed,
  findDocAccess,
  findDocLinkPreviewPage,
  findDocLinkPreviewWork,
  findPublicDocLinkPreviewPage,
  findWorkspaceMember,
  listDocLinkPreviewPages,
  listDocLinkPreviewPagesForUrls,
  listPublicDocLinkPreviewPages,
  saveLinkPreviewPage,
  setDocPublicLink,
  setWorkspaceLinkPreviews,
  setWorkspacePublicDocLinks,
  shareDoc,
  sweepLinkPreviewPages,
} from "../src/index.ts";
import {
  addWorkspaceMemberForTests,
  readLinkPreviewPagesForTests,
  setLinkPreviewPageForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Link previews in docs against the real local Postgres
 * (`docLinkPreviews.ts`): listing a page on a doc (editors only, raising
 * its format once, at most `docMaxLinkPreviewsPerDoc`), reading the pages
 * a doc lists and no other, by its public link too, the workspace's
 * switch, and the sweep never taking a page a doc lists.
 */

const makeTeam = (name = "Fernhill") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string) =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role: "member" });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    const owned = (userId: string, title = "Reading list", kind: DocKind = "doc") =>
      Effect.gen(function* () {
        const doc = yield* createDoc(yield* memberOf(userId), { title, kind });
        return yield* docOf(userId, doc.id);
      });
    /** The workspace's page of `url`, read as the server reads one. */
    const readPage = (url: string, title = "Kestrel Freight") =>
      Effect.gen(function* () {
        yield* claimLinkPreviewPages(workspace.id, [url]);
        yield* saveLinkPreviewPage(workspace.id, url, {
          title,
          siteName: "Kestrel",
          imageUrl: "https://cdn.example.com/a.png",
          imageWidth: 1200,
          imageHeight: 630,
        });
      });
    return { workspace, founder, add, memberOf, docOf, owned, readPage };
  });

const user = (userId: string) => ({ kind: "user", userId }) as const;

const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result) ? result.failure : undefined,
  );

const listedCount = (docId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ count: number }>(
        sql`select count(*)::int as count from doc_link_previews where doc_id = ${docId}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.count ?? 0;
  });

describe("doc link previews", () => {
  it.live(
    "lets the owner and editors list a page, raising the doc's format once, and anyone with the doc read it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const eli = yield* team.add("Eli");
          const vic = yield* team.add("Vic");
          const owner = yield* team.owned(maya);
          yield* shareDoc(owner, { target: user(eli), role: "edit" });
          yield* shareDoc(owner, { target: user(vic), role: "view" });
          const url = "https://kestrel.example.com/";
          yield* team.readPage(url);

          const attached = yield* attachDocLinkPreview(owner, url);
          assert.isTrue(attached.formatVersionUpgraded);
          assert.strictEqual(attached.formatVersion, docMediaFormatVersion);
          assert.strictEqual(attached.page.url, url);
          assert.strictEqual(attached.page.state, "ready");
          assert.strictEqual(attached.page.title, "Kestrel Freight");
          assert.strictEqual(attached.page.imageWidth, 1200);
          const [stored] = yield* readLinkPreviewPagesForTests(team.workspace.id, [url]);
          assert.strictEqual(attached.page.id, stored?.id);

          const editor = yield* team.docOf(eli, owner.docId);
          const again = yield* attachDocLinkPreview(editor, url);
          assert.isFalse(again.formatVersionUpgraded);
          assert.strictEqual(again.page.id, attached.page.id);
          assert.strictEqual(yield* listedCount(owner.docId), 1);

          const viewer = yield* team.docOf(vic, owner.docId);
          assert.instanceOf(yield* failureOf(attachDocLinkPreview(viewer, url)), DocRoleNotAllowed);
          assert.deepStrictEqual(
            yield* findDocLinkPreviewPage(viewer, attached.page.id),
            attached.page,
          );
          assert.deepStrictEqual(
            yield* listDocLinkPreviewPagesForUrls(viewer, [url, "https://other.example.com/"]),
            [attached.page],
          );
          assert.deepStrictEqual(yield* listDocLinkPreviewPagesForUrls(viewer, []), []);
        }),
      ),
    timeout,
  );

  it.live("lists only pages the workspace read, and reads only pages the doc lists", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const other = yield* makeTeam("Kestrel");
        const doc = yield* team.owned(team.founder);
        const sibling = yield* team.owned(team.founder, "Sibling");
        const url = "https://kestrel.example.com/";
        // Read by the other workspace only.
        yield* other.readPage(url);
        assert.instanceOf(yield* failureOf(attachDocLinkPreview(doc, url)), DocLinkPreviewNotFound);
        assert.strictEqual(yield* listedCount(doc.docId), 0);

        yield* team.readPage(url);
        const { page } = yield* attachDocLinkPreview(doc, url);
        const [foreignPage] = yield* readLinkPreviewPagesForTests(other.workspace.id, [url]);
        const foreignDoc = yield* other.owned(other.founder);
        for (const [access, pageId] of [
          [sibling, page.id],
          [foreignDoc, page.id],
          [doc, foreignPage?.id ?? ""],
          [doc, "not-a-uuid"],
          [doc, crypto.randomUUID()],
        ] as const) {
          assert.instanceOf(
            yield* failureOf(findDocLinkPreviewPage(access, pageId)),
            DocLinkPreviewNotFound,
          );
        }
        assert.deepStrictEqual(yield* listDocLinkPreviewPagesForUrls(sibling, [url]), []);
      }),
    ),
  );

  it.live(
    "lists every page a doc lists for its viewers, commenters and editors, and no other doc's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const other = yield* makeTeam("Kestrel");
          const maya = yield* team.add("Maya");
          const eli = yield* team.add("Eli");
          const vic = yield* team.add("Vic");
          const cam = yield* team.add("Cam");
          const owner = yield* team.owned(maya);
          const sibling = yield* team.owned(maya, "Sibling");
          yield* shareDoc(owner, { target: user(eli), role: "edit" });
          yield* shareDoc(owner, { target: user(vic), role: "view" });
          yield* shareDoc(owner, { target: user(cam), role: "comment" });
          const first = "https://b.example.com/";
          const second = "https://a.example.com/";
          yield* team.readPage(first);
          yield* team.readPage(second, "Alder");
          // The same link read and listed by another workspace's doc.
          yield* other.readPage(first);
          const foreignDoc = yield* other.owned(other.founder);
          const foreign = yield* attachDocLinkPreview(foreignDoc, first);
          assert.deepStrictEqual(yield* listDocLinkPreviewPages(owner), []);

          const a = yield* attachDocLinkPreview(owner, first);
          const b = yield* attachDocLinkPreview(owner, second);
          for (const userId of [maya, eli, vic, cam]) {
            const access = yield* team.docOf(userId, owner.docId);
            // By link, so a list reads the same however it was listed.
            assert.deepStrictEqual(yield* listDocLinkPreviewPages(access), [b.page, a.page]);
          }
          assert.deepStrictEqual(yield* listDocLinkPreviewPages(sibling), []);
          assert.deepStrictEqual(yield* listDocLinkPreviewPages(foreignDoc), [foreign.page]);
          assert.notStrictEqual(foreign.page.id, a.page.id);
        }),
      ),
    timeout,
  );

  it.live("answers nothing while the workspace shows no link previews", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const url = "https://kestrel.example.com/";
        yield* team.readPage(url);
        const { page } = yield* attachDocLinkPreview(doc, url);
        const founder = yield* team.memberOf(team.founder);
        yield* setWorkspaceLinkPreviews(founder, false);
        assert.instanceOf(
          yield* failureOf(findDocLinkPreviewPage(doc, page.id)),
          DocLinkPreviewNotFound,
        );
        assert.instanceOf(yield* failureOf(attachDocLinkPreview(doc, url)), DocLinkPreviewNotFound);
        assert.deepStrictEqual(yield* listDocLinkPreviewPagesForUrls(doc, [url]), []);
        assert.deepStrictEqual(yield* listDocLinkPreviewPages(doc), []);
        yield* setWorkspaceLinkPreviews(founder, true);
        assert.deepStrictEqual(yield* listDocLinkPreviewPages(doc), [page]);
        assert.strictEqual((yield* findDocLinkPreviewPage(doc, page.id)).id, page.id);
      }),
    ),
  );

  it.live("refuses a page past the doc's limit, counted under its lock", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const drizzle = drizzleOf(yield* Database);
        // The limit's worth of pages, listed straight into Postgres.
        yield* drizzle
          .execute(
            sql`with pages as (
                insert into link_preview_pages (workspace_id, url, state)
                select ${team.workspace.id}::uuid, 'https://p' || n || '.example.com/', 'none'
                from generate_series(1, ${docMaxLinkPreviewsPerDoc}) as n
                returning id
              )
              insert into doc_link_previews (workspace_id, doc_id, page_id)
              select ${team.workspace.id}::uuid, ${doc.docId}::uuid, id from pages`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        const url = "https://kestrel.example.com/";
        yield* team.readPage(url);
        assert.instanceOf(
          yield* failureOf(attachDocLinkPreview(doc, url)),
          DocLinkPreviewLimitReached,
        );
        // A page it lists already is still fine.
        const listed = yield* attachDocLinkPreview(doc, "https://p1.example.com/");
        assert.strictEqual(listed.page.state, "none");
        assert.strictEqual(yield* listedCount(doc.docId), docMaxLinkPreviewsPerDoc);
      }),
    ),
  );

  it.live("serves the pages a doc lists by its public link's token while the link is on", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const sibling = yield* team.owned(team.founder, "Sibling");
        const first = "https://a.example.com/";
        const second = "https://b.example.com/";
        yield* team.readPage(first, "A");
        yield* team.readPage(second, "B");
        const { page: a } = yield* attachDocLinkPreview(doc, first);
        const { page: b } = yield* attachDocLinkPreview(doc, second);
        const { page: elsewhere } = yield* attachDocLinkPreview(sibling, second);
        assert.strictEqual(elsewhere.id, b.id);
        const token = (yield* setDocPublicLink(doc, true)).doc.publicLink?.token ?? "";

        assert.deepStrictEqual(yield* listPublicDocLinkPreviewPages(token), [a, b]);
        assert.deepStrictEqual(yield* findPublicDocLinkPreviewPage(token, a.id), a);
        assert.isNull(yield* findPublicDocLinkPreviewPage(token, crypto.randomUUID()));
        assert.isNull(yield* findPublicDocLinkPreviewPage("not-a-token", a.id));
        assert.deepStrictEqual(yield* listPublicDocLinkPreviewPages("not-a-token"), []);

        yield* setWorkspacePublicDocLinks(yield* team.memberOf(team.founder), false);
        assert.isNull(yield* findPublicDocLinkPreviewPage(token, a.id));
        assert.deepStrictEqual(yield* listPublicDocLinkPreviewPages(token), []);
      }),
    ),
  );

  it.live("never sweeps a page a doc lists, and lets it go with the doc", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const listed = "https://listed.example.com/";
        const unlisted = "https://unlisted.example.com/";
        yield* team.readPage(listed);
        yield* team.readPage(unlisted);
        yield* attachDocLinkPreview(doc, listed);
        const longAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
        for (const url of [listed, unlisted]) {
          yield* setLinkPreviewPageForTests(team.workspace.id, url, { expiresAt: longAgo });
        }
        const swept = yield* sweepLinkPreviewPages({ onlyWorkspaceIds: [team.workspace.id] });
        assert.deepStrictEqual(swept, { removed: 1, kept: 1 });
        const left = yield* readLinkPreviewPagesForTests(team.workspace.id, [listed, unlisted]);
        assert.deepStrictEqual(
          left.map((page) => page.url),
          [listed],
        );

        yield* deleteDoc(yield* team.memberOf(team.founder), doc.docId);
        assert.strictEqual(yield* listedCount(doc.docId), 0);
        yield* setLinkPreviewPageForTests(team.workspace.id, listed, { expiresAt: longAgo });
        // Looked at just now: stamp it as never looked at, so this run takes it.
        const drizzle = drizzleOf(yield* Database);
        yield* drizzle
          .execute(
            sql`update link_preview_pages set sweep_checked_at = null
              where workspace_id = ${team.workspace.id}::uuid`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        assert.deepStrictEqual(
          yield* sweepLinkPreviewPages({ onlyWorkspaceIds: [team.workspace.id] }),
          { removed: 1, kept: 0 },
        );
      }),
    ),
  );

  it.live(
    "says what a doc's preview needs before listing: off, a read, a wait, or nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const doc = yield* team.owned(team.founder);
          const url = "https://kestrel.example.com/work";
          assert.strictEqual(yield* findDocLinkPreviewWork(doc, url), "read");
          yield* claimLinkPreviewPages(team.workspace.id, [url]);
          assert.strictEqual(yield* findDocLinkPreviewWork(doc, url), "wait");
          yield* saveLinkPreviewPage(team.workspace.id, url, { title: "Kestrel" });
          assert.strictEqual(yield* findDocLinkPreviewWork(doc, url), "fresh");
          yield* setLinkPreviewPageForTests(team.workspace.id, url, {
            expiresAt: new Date(Date.now() - 60_000),
          });
          assert.strictEqual(yield* findDocLinkPreviewWork(doc, url), "read");
          yield* setLinkPreviewPageForTests(team.workspace.id, url, {
            state: "loading",
            fetchingSince: new Date(Date.now() - 10 * 60_000),
          });
          assert.strictEqual(yield* findDocLinkPreviewWork(doc, url), "read");

          yield* setWorkspaceLinkPreviews(yield* team.memberOf(team.founder), false);
          assert.strictEqual(yield* findDocLinkPreviewWork(doc, url), "off");
        }),
      ),
    timeout,
  );

  it.live(
    "copies only the pages the source lists to a copy, raising its format, for an editor of both",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const vic = yield* team.add("Vic");
          const source = yield* team.owned(team.founder, "Source");
          const target = yield* team.owned(team.founder, "Copy");
          const listed = "https://listed.example.com/";
          const unlisted = "https://unlisted.example.com/";
          yield* team.readPage(listed);
          yield* team.readPage(unlisted);
          yield* attachDocLinkPreview(source, listed);

          const copied = yield* copyDocLinkPreviews(source, target, [listed, unlisted, listed]);
          assert.strictEqual(copied.copied, 1);
          assert.isTrue(copied.formatVersionUpgraded);
          assert.strictEqual(copied.formatVersion, docMediaFormatVersion);
          assert.deepStrictEqual(
            (yield* listDocLinkPreviewPagesForUrls(target, [listed, unlisted])).map(
              (page) => page.url,
            ),
            [listed],
          );
          const empty = yield* copyDocLinkPreviews(source, target, []);
          assert.deepStrictEqual(empty, {
            copied: 0,
            formatVersion: target.formatVersion,
            formatVersionUpgraded: false,
          });

          yield* shareDoc(source, { target: user(vic), role: "view" });
          const viewerSource = yield* team.docOf(vic, source.docId);
          const vicOwn = yield* team.owned(vic, "Vic's");
          assert.instanceOf(
            yield* failureOf(copyDocLinkPreviews(viewerSource, vicOwn, [listed])),
            DocRoleNotAllowed,
          );
          const mayaOwn = yield* team.owned(maya, "Maya's");
          assert.isDefined(yield* failureOf(copyDocLinkPreviews(source, mayaOwn, [listed])));
          assert.strictEqual(yield* listedCount(mayaOwn.docId), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "lists no page on a deck or workbook, whose format no preview may raise",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const url = "https://kestrel.example.com/";
          yield* team.readPage(url);
          const source = yield* team.owned(team.founder, "Notes");
          yield* attachDocLinkPreview(source, url);
          for (const kind of ["slides", "sheets"] as const) {
            const target = yield* team.owned(team.founder, "Plan", kind);
            assert.instanceOf(
              yield* failureOf(attachDocLinkPreview(target, url)),
              DocLinkPreviewNotFound,
            );
            assert.deepStrictEqual(yield* copyDocLinkPreviews(source, target, [url]), {
              copied: 0,
              formatVersion: docStartFormatVersion,
              formatVersionUpgraded: false,
            });
            const after = yield* team.docOf(team.founder, target.docId);
            assert.strictEqual(after.formatVersion, docStartFormatVersion);
            assert.strictEqual(yield* listedCount(target.docId), 0);
          }
        }),
      ),
    timeout,
  );
});
