import {
  CreateDocCommentRequest,
  DocImageUploaded as SharedDocImageUploaded,
  DocLinkPreviewList as SharedDocLinkPreviewList,
  DocLinkPreviewResolved as SharedDocLinkPreviewResolved,
  docImagePath,
  docImagesPath,
  docLinkPreviewPicturePath,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  ResolveDocLinkPreviewRequest,
} from "@zeke/shared";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { withDocKindsOnDocRoutes } from "../src/lib/docKindsRoutes.ts";
import {
  type DocImageUploaded,
  type DocLinkPreviewList,
  type DocLinkPreviewResolved,
  readDocImageUploaded,
  readDocLinkPreviewList,
  readDocLinkPreviewResolved,
} from "../src/lib/wire.ts";
import { imageId, pageId, pngBytes, previewOf, uploadedOf } from "./docMediaFakes.ts";
import { acmeWorkspace, fakeFetch, json, noWait } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const workspaceId = acmeWorkspace.id;
const origin = "https://work.zeke.so";

const sharedDecodes = (schema: Schema.Decoder<unknown>, encoded: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(schema)(encoded));

const bytesResponse = (bytes: Uint8Array, headers: Record<string, string> = {}) =>
  new Response(new Uint8Array(bytes), { status: 200, headers });

const apiWith = (route: Parameters<typeof fakeFetch>[0]) => {
  const fake = fakeFetch(route);
  return {
    ...fake,
    api: createApiClient({
      serverOrigin: origin,
      scheme: "zeke",
      fetch: fake.fetch,
      sleep: noWait,
    }),
  };
};

describe("doc media wire contracts", () => {
  const uploaded = uploadedOf(imageId, docId);
  const list = {
    _tag: "DocLinkPreviewList",
    previews: [
      previewOf("https://kestrel.example/fleet"),
      {
        pageId,
        url: "https://fernhill.example",
        state: "loading",
        hasImage: false,
        hasIcon: false,
      },
    ],
  } as const;
  const resolved = {
    _tag: "DocLinkPreviewResolved",
    preview: previewOf("https://kestrel.example/fleet"),
    formatVersion: 2,
  } as const;

  it("has types every server answer fits, both ways", () => {
    expectTypeOf<typeof SharedDocImageUploaded.Encoded>().toExtend<DocImageUploaded>();
    expectTypeOf<DocImageUploaded>().toExtend<typeof SharedDocImageUploaded.Encoded>();
    expectTypeOf<typeof SharedDocLinkPreviewList.Encoded>().toExtend<DocLinkPreviewList>();
    expectTypeOf<DocLinkPreviewList>().toExtend<typeof SharedDocLinkPreviewList.Encoded>();
    expectTypeOf<typeof SharedDocLinkPreviewResolved.Encoded>().toExtend<DocLinkPreviewResolved>();
    expectTypeOf<DocLinkPreviewResolved>().toExtend<typeof SharedDocLinkPreviewResolved.Encoded>();
  });

  it("accepts what the shared Schemas accept, as they encode it", () => {
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedDocImageUploaded, uploaded, readDocImageUploaded],
      [SharedDocLinkPreviewList, list, readDocLinkPreviewList],
      [
        SharedDocLinkPreviewList,
        { _tag: "DocLinkPreviewList", previews: [] },
        readDocLinkPreviewList,
      ],
      [SharedDocLinkPreviewResolved, resolved, readDocLinkPreviewResolved],
    ];
    for (const [schema, sample, read] of cases) {
      expect({ shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        shared: true,
        app: sample,
      });
    }
  });

  it("refuses what the shared Schemas refuse", () => {
    const image = uploaded.image;
    const preview = list.previews[0];
    const cases: ReadonlyArray<
      readonly [Schema.Decoder<unknown>, unknown, (body: unknown) => unknown]
    > = [
      [SharedDocImageUploaded, { ...uploaded, image: { ...image, id: "x" } }, readDocImageUploaded],
      [
        SharedDocImageUploaded,
        { ...uploaded, image: { ...image, contentType: "image/svg+xml" } },
        readDocImageUploaded,
      ],
      [
        SharedDocImageUploaded,
        { ...uploaded, image: { ...image, size: docImageMaxBytes + 1 } },
        readDocImageUploaded,
      ],
      [
        SharedDocImageUploaded,
        { ...uploaded, image: { ...image, width: 0 } },
        readDocImageUploaded,
      ],
      [SharedDocImageUploaded, { ...uploaded, formatVersion: 0 }, readDocImageUploaded],
      [
        SharedDocLinkPreviewList,
        { ...list, previews: [{ ...preview, state: "done" }] },
        readDocLinkPreviewList,
      ],
      [
        SharedDocLinkPreviewList,
        { ...list, previews: [{ ...preview, pageId: "page-1" }] },
        readDocLinkPreviewList,
      ],
      [
        SharedDocLinkPreviewList,
        { ...list, previews: [{ ...preview, title: "x".repeat(401) }] },
        readDocLinkPreviewList,
      ],
      [
        SharedDocLinkPreviewList,
        { ...list, previews: [{ ...preview, hasImage: "yes" }] },
        readDocLinkPreviewList,
      ],
      [
        SharedDocLinkPreviewResolved,
        { ...resolved, preview: { ...preview, url: "x".repeat(2001) } },
        readDocLinkPreviewResolved,
      ],
    ];
    for (const [schema, sample, read] of cases) {
      expect({ shared: sharedDecodes(schema, sample), app: read(sample) }).toEqual({
        shared: false,
        app: undefined,
      });
    }
  });
});

describe("the doc media routes", () => {
  it("uploads an image's raw bytes as octet-stream, with the session in a header", async () => {
    const { api, requests } = apiWith(() => json(200, uploadedOf(imageId, docId)));
    const bytes = pngBytes();
    const result = await api.uploadDocImage("session-secret", workspaceId, docId, bytes);
    expect(result).toEqual({ ok: true, value: uploadedOf(imageId, docId) });
    const [sent] = requests;
    expect(sent?.url).toBe(
      `${origin}${withDocKindsOnDocRoutes(docImagesPath(workspaceId, docId))}`,
    );
    expect(sent?.method).toBe("POST");
    expect(sent?.headers["content-type"]).toBe("application/octet-stream");
    expect(sent?.headers["authorization"]).toBe("Bearer session-secret");
    expect(sent?.bytes).toEqual(bytes);
    expect(sent?.url).not.toContain("session-secret");
  });

  it("says calmly when the storage pool is full, the person may not edit, or the image is refused", async () => {
    for (const [status, tag] of [
      [409, "StoragePoolFull"],
      [403, "DocActionNotAllowed"],
      [400, "InvalidWorkspaceRequest"],
    ] as const) {
      const { api } = apiWith(() => json(status, { _tag: tag, message: "No." }));
      const result = await api.uploadDocImage("t", workspaceId, docId, pngBytes());
      expect(result).toEqual({ ok: false, error: { kind: "refused", tag, status } });
    }
  });

  it("reads an image's bytes, refusing a body over the limit before or after reading it", async () => {
    const bytes = pngBytes();
    const { api, requests } = apiWith(() => bytesResponse(bytes));
    const read = await api.readDocImage("t", workspaceId, docId, imageId, docImageMaxBytes);
    expect(read).toEqual({ ok: true, value: bytes });
    expect(requests[0]?.url).toBe(
      `${origin}${withDocKindsOnDocRoutes(docImagePath(workspaceId, docId, imageId))}`,
    );
    expect(requests[0]?.headers["accept"]).toBe("*/*");

    const said = apiWith(() => bytesResponse(bytes, { "content-length": String(1_000_000) }));
    expect(await said.api.readDocImage("t", workspaceId, docId, imageId, 1000)).toEqual({
      ok: false,
      error: { kind: "invalid_response" },
    });
    const unsaid = apiWith(() => bytesResponse(bytes));
    expect(await unsaid.api.readDocImage("t", workspaceId, docId, imageId, 10)).toEqual({
      ok: false,
      error: { kind: "invalid_response" },
    });
    const gone = apiWith(() => json(404, { _tag: "DocImageNotFound", message: "No." }));
    expect(await gone.api.readDocImage("t", workspaceId, docId, imageId, 1000)).toEqual({
      ok: false,
      error: { kind: "refused", tag: "DocImageNotFound", status: 404 },
    });
  });

  it("lists, resolves and reads a preview's pictures on the doc's own routes", async () => {
    const url = "https://kestrel.example/fleet";
    const { api, requests } = apiWith((request) =>
      request.url.split("?")[0]!.endsWith("/resolve")
        ? json(200, {
            _tag: "DocLinkPreviewResolved",
            preview: previewOf(url),
            formatVersion: 2,
          })
        : request.url.split("?")[0]!.endsWith("/link-previews")
          ? json(200, { _tag: "DocLinkPreviewList", previews: [previewOf(url)] })
          : bytesResponse(pngBytes(8, 8)),
    );
    const listed = await api.listDocLinkPreviews("t", workspaceId, docId);
    expect(listed.ok && listed.value.previews.map((each) => each.url)).toEqual([url]);
    const resolvedAnswer = await api.resolveDocLinkPreview("t", workspaceId, docId, url);
    expect(resolvedAnswer.ok && resolvedAnswer.value.preview.pageId).toBe(pageId);
    const picture = await api.readDocLinkPreviewPicture(
      "t",
      workspaceId,
      docId,
      pageId,
      "icon",
      1000,
    );
    expect(picture.ok).toBe(true);
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", `${origin}${withDocKindsOnDocRoutes(docLinkPreviewsPath(workspaceId, docId))}`],
      [
        "POST",
        `${origin}${withDocKindsOnDocRoutes(docLinkPreviewsResolvePath(workspaceId, docId))}`,
      ],
      [
        "GET",
        `${origin}${withDocKindsOnDocRoutes(docLinkPreviewPicturePath(workspaceId, docId, pageId, "icon"))}`,
      ],
    ]);
    // The resolve body is the shared request, nothing more.
    const body: unknown = JSON.parse(requests[1]?.body ?? "null");
    expect(sharedDecodes(ResolveDocLinkPreviewRequest, body)).toBe(true);
    expect(body).toEqual({ url });
  });

  it("sends every raw-bytes call, and only those, through the bytes transport", async () => {
    const url = "https://kestrel.example/fleet";
    const route = (request: { readonly url: string }) =>
      request.url.split("?")[0]!.endsWith("/images")
        ? json(200, uploadedOf(imageId, docId))
        : request.url.split("?")[0]!.endsWith("/link-previews")
          ? json(200, { _tag: "DocLinkPreviewList", previews: [previewOf(url)] })
          : bytesResponse(pngBytes(8, 8));
    const jsonFetch = fakeFetch(route);
    const bytes = fakeFetch(route);
    const api = createApiClient({
      serverOrigin: origin,
      scheme: "zeke",
      fetch: jsonFetch.fetch,
      fetchBytes: bytes.fetch,
      sleep: noWait,
    });
    await api.uploadDocImage("t", workspaceId, docId, pngBytes());
    await api.readDocImage("t", workspaceId, docId, imageId, docImageMaxBytes);
    await api.readDocLinkPreviewPicture("t", workspaceId, docId, pageId, "image", 1000);
    await api.listDocLinkPreviews("t", workspaceId, docId);
    expect(bytes.requests.map((request) => [request.method, request.url])).toEqual([
      ["POST", `${origin}${withDocKindsOnDocRoutes(docImagesPath(workspaceId, docId))}`],
      ["GET", `${origin}${withDocKindsOnDocRoutes(docImagePath(workspaceId, docId, imageId))}`],
      [
        "GET",
        `${origin}${withDocKindsOnDocRoutes(docLinkPreviewPicturePath(workspaceId, docId, pageId, "image"))}`,
      ],
    ]);
    expect(jsonFetch.requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", `${origin}${withDocKindsOnDocRoutes(docLinkPreviewsPath(workspaceId, docId))}`],
    ]);
  });

  it("sends a comment on a whole image as the shared request takes it", async () => {
    const { api, requests } = apiWith(() => json(500, {}));
    await api.createDocComment("t", workspaceId, docId, {
      body: "Is this the right van?",
      quote: "Bay 4",
      anchor: null,
      targetBlockId: "img-1",
    });
    const body: unknown = JSON.parse(requests[0]?.body ?? "null");
    expect(sharedDecodes(CreateDocCommentRequest, body)).toBe(true);
    expect(body).toMatchObject({ anchor: null, targetBlockId: "img-1" });
    // Both at once is never a comment the server takes.
    expect(
      sharedDecodes(CreateDocCommentRequest, {
        body: "Is this the right van?",
        quote: "Bay 4",
        anchor: { start: "AQID", end: "BAUG" },
        targetBlockId: "img-1",
      }),
    ).toBe(false);
  });
});
