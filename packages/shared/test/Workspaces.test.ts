import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  CreateWorkspaceRequest,
  Workspace,
  WorkspaceId,
  WorkspaceList,
  WorkspaceName,
  workspaceNameMaxLength,
  WorkspaceNotFound,
  workspacePath,
  WorkspacePublicDocLinks,
  workspacePublicDocLinkPath,
  workspacePublicDocLinksPath,
} from "../src/index.ts";

const decodeName = Schema.decodeUnknownEffect(WorkspaceName);

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

describe("WorkspaceName", () => {
  it.effect("trims the spaces around a name", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* decodeName("  Acme  "), "Acme");
      assert.strictEqual(yield* decodeName("Acme Labs"), "Acme Labs");
    }),
  );

  it.effect("accepts 80 characters after trimming", () =>
    Effect.gen(function* () {
      const longest = "a".repeat(workspaceNameMaxLength);
      assert.strictEqual(yield* decodeName(`  ${longest}  `), longest);
    }),
  );

  it.effect("refuses an empty name, a name of only spaces and 81 characters", () =>
    Effect.gen(function* () {
      yield* fails(decodeName(""));
      yield* fails(decodeName("   "));
      yield* fails(decodeName("a".repeat(workspaceNameMaxLength + 1)));
      yield* fails(decodeName(42));
    }),
  );

  it.effect("refuses a control character inside the name", () =>
    Effect.gen(function* () {
      for (const name of [
        "a\u0000b",
        "a\nb",
        "a\r\nb",
        "a\tb",
        "a\u001fb",
        "a\u007fb",
        "a\u009fb",
      ]) {
        yield* fails(decodeName(name));
      }
      // Around the name, tabs and line breaks are spaces, and trimmed away.
      assert.strictEqual(yield* decodeName("\tAcme\n"), "Acme");
      // Printable characters just past the control ranges are fine.
      assert.strictEqual(yield* decodeName("a\u00a0b é 😀"), "a\u00a0b é 😀");
    }),
  );

  it.effect("refuses line and paragraph separators inside the name", () =>
    Effect.gen(function* () {
      yield* fails(decodeName("a\u2028b"));
      yield* fails(decodeName("a\u2029b"));
    }),
  );

  it.effect("refuses a lone surrogate", () =>
    Effect.gen(function* () {
      yield* fails(decodeName("a\ud800b"));
      yield* fails(decodeName("a\udc00b"));
      yield* fails(decodeName("\ud83d"));
    }),
  );

  it.effect("refuses the bidirectional overrides and isolates", () =>
    Effect.gen(function* () {
      for (const control of [
        "\u202a",
        "\u202b",
        "\u202c",
        "\u202d",
        "\u202e",
        "\u2066",
        "\u2067",
        "\u2068",
        "\u2069",
      ]) {
        yield* fails(decodeName(`Acme${control}Labs`));
      }
    }),
  );

  it.effect("refuses a name with no visible character", () =>
    Effect.gen(function* () {
      // Zero-width space, joiner and non-joiner, a word joiner, an accent
      // mark on nothing, and an emoji variation selector.
      for (const name of ["\u200b", "\u200d", "\u200c\u200d", "\u2060", "\u0301", "\ufe0f"]) {
        yield* fails(decodeName(name));
      }
    }),
  );

  it.effect("accepts names in any script, with emoji, symbols or only numbers", () =>
    Effect.gen(function* () {
      for (const name of [
        "Ünïcödé",
        // The same name written with combining accent marks.
        "U\u0308ni\u0308co\u0308de\u0301",
        "日本語",
        // An emoji held together by zero-width joiners.
        "👩\u200d👩\u200d👧 Family",
        "R&D",
        "مرحبا",
        "42",
        // A zero-width non-joiner, as Persian uses it.
        "می\u200cخواهم",
      ]) {
        assert.strictEqual(yield* decodeName(name), name);
      }
    }),
  );

  it.effect("is trimmed inside a request body", () =>
    Effect.gen(function* () {
      // As the server gets it: JSON of unknown shape.
      const json: unknown = { name: " Acme " };
      const body = yield* Schema.decodeUnknownEffect(CreateWorkspaceRequest)(json);
      assert.deepStrictEqual(body, { name: "Acme" });
      yield* fails(Schema.decodeUnknownEffect(CreateWorkspaceRequest)({ title: "Acme" }));
    }),
  );
});

describe("WorkspaceId", () => {
  const decodeId = Schema.decodeUnknownEffect(WorkspaceId);

  it.effect("accepts a UUID in lower or upper case", () =>
    Effect.gen(function* () {
      const id = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
      assert.strictEqual(yield* decodeId(id), id);
      assert.strictEqual(yield* decodeId(id.toUpperCase()), id.toUpperCase());
    }),
  );

  it.effect("refuses anything else", () =>
    Effect.gen(function* () {
      yield* fails(decodeId(""));
      yield* fails(decodeId("not-a-uuid"));
      yield* fails(decodeId("3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e-extra"));
      yield* fails(decodeId("3f2b8c1e4d5a4b6c8d7e9f0a1b2c3d4e"));
    }),
  );
});

describe("workspacePath", () => {
  it("names one workspace under /api/workspaces", () => {
    assert.strictEqual(workspacePath("abc"), "/api/workspaces/abc");
  });
});

describe("the public doc links paths", () => {
  it("name the list and one doc under the workspace, each value in its own segment", () => {
    assert.strictEqual(workspacePublicDocLinksPath("w"), "/api/workspaces/w/public-doc-links");
    assert.strictEqual(
      workspacePublicDocLinkPath("w", "a/b"),
      "/api/workspaces/w/public-doc-links/a%2Fb",
    );
  });
});

describe("WorkspacePublicDocLinks", () => {
  it.effect("decodes the encoded form and encodes it back unchanged", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "WorkspacePublicDocLinks",
        enabled: true,
        links: [
          {
            docId: "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e",
            title: "Launch plan",
            enabledByUserId: "u1",
            enabledByName: "Ada",
            enabledAt: "2026-01-02T03:04:05.000Z",
          },
        ],
      } as const;
      const decoded = yield* Schema.decodeEffect(WorkspacePublicDocLinks)(encoded);
      assert.deepStrictEqual(yield* Schema.encodeEffect(WorkspacePublicDocLinks)(decoded), encoded);
    }),
  );
});

describe("Workspace and WorkspaceList", () => {
  it.effect("decode the encoded form and encode it back unchanged", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "WorkspaceList",
        workspaces: [
          {
            _tag: "Workspace",
            id: "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e",
            name: "Acme",
            role: "owner",
          },
          {
            _tag: "Workspace",
            id: "4f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e",
            name: "Beta",
            role: "admin",
            publicDocLinksEnabled: false,
          },
        ],
      } as const;
      const list = yield* Schema.decodeEffect(WorkspaceList)(encoded);
      assert.strictEqual(list.workspaces[0]?.role, "owner");
      assert.deepStrictEqual(yield* Schema.encodeEffect(WorkspaceList)(list), encoded);
    }),
  );

  it.effect("refuse an unknown role", () =>
    fails(
      Schema.decodeUnknownEffect(Workspace)({
        _tag: "Workspace",
        id: "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e",
        name: "Acme",
        role: "superuser",
      }),
    ),
  );
});

describe("the workspace error bodies", () => {
  it.effect("encode as their tag and message", () =>
    Effect.gen(function* () {
      const body = yield* Schema.encodeEffect(WorkspaceNotFound)(
        new WorkspaceNotFound({ message: "Not here." }),
      );
      assert.deepStrictEqual(body, { _tag: "WorkspaceNotFound", message: "Not here." });
    }),
  );
});
