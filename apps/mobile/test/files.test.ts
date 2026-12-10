import { DatabaseSync } from "node:sqlite";
import { maxFileSize, maxImageSide } from "@zeke/shared/messageFileRules";
import { describe, expect, it } from "vitest";
import type { FileReadRequest } from "../src/lib/apiClient.ts";
import { cacheMigrations, deviceMetaKeys, openCacheDb } from "../src/lib/cacheDb.ts";
import {
  checkPickedFiles,
  claimedTooLarge,
  type DownloadPlace,
  downloadPlaceOf,
  extensionBadge,
  fileViewOf,
  mayDecode,
  opensInShareSheet,
  type PickedFile,
  safeFileName,
  tileSizeOf,
} from "../src/lib/fileModel.ts";
import type { MessageFile } from "../src/lib/wire.ts";
import {
  type FileTransferPlatform,
  maxDownloadBytes,
  rememberedReads,
} from "../src/state/fileAccess.ts";
import type { FilePlatform } from "../src/state/sessionController.ts";
import { maxRunningUploads, type StagedUpload, uploadsIn } from "../src/state/uploadController.ts";
import { adaInAcme, chatSetup, generalPath, sentBody, serverOrigin } from "./chatServer.ts";
import { uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  designWorkspace,
  json,
  nodeSqliteDriver,
  type RecordedRequest,
  settle,
} from "./fakes.ts";
import { generalChannel } from "./shellSamples.ts";

/**
 * Files and media on the phone: which picked files may be attached, their
 * uploads in pieces (progress, cancel, retry, starting over), sending files
 * alone, the cleanup of uploads not sent (removing a file, leaving a box,
 * switching, and the installation's removal at each sign-in), and where
 * downloads are kept and which pictures are drawn.
 */

const place = { channelId: generalChannel.id, parentMessageId: null } as const;
const pieceSize = 4;

/** The file routes of `MessageFiles.ts` over uploads kept in memory, with switches to hold or refuse. */
const fileServer = () => {
  interface Upload {
    readonly fileId: string;
    readonly size: number;
    readonly pieces: Map<number, Uint8Array>;
    readonly body: Record<string, unknown>;
    complete: boolean;
    removed: boolean;
    preview?: Uint8Array;
  }
  const uploads = new Map<string, Upload>();
  let ids = 0;
  const holds = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const refusals = new Map<string, Array<() => Response | Promise<Response>>>();
  const removeAnswers: Array<{ readonly removed: number; readonly remaining: number }> = [];

  const held = (key: string, request: RecordedRequest, answer: () => Response) => {
    if (!holding.has(key)) {
      return answer();
    }
    return new Promise<Response>((resolve, reject) => {
      const waiting = holds.get(key) ?? [];
      waiting.push(() => resolve(answer()));
      holds.set(key, waiting);
      request.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  };

  const refused = (key: string) => {
    const queue = refusals.get(key);
    const next = queue?.shift();
    return next;
  };

  const route = (request: RecordedRequest): Response | Promise<Response> | undefined => {
    const path = request.url.slice(serverOrigin.length);
    if (/\/messages(?:\?|$)/.test(path) && request.method === "POST") {
      return refused("message")?.();
    }
    if (path === "/api/me/unsent-uploads/remove" && request.method === "POST") {
      return held("remove", request, () => {
        const answer = removeAnswers.shift() ?? { removed: 0, remaining: 0 };
        return json(200, { _tag: "UnsentUploadsRemoved", ...answer });
      });
    }
    const match =
      /^\/api\/workspaces\/[^/]+\/channels\/[^/]+\/files(?:\/([^/]+)(?:\/(pieces|complete|preview)(?:\/(\d+))?)?)?$/.exec(
        path,
      );
    if (match === null) {
      return undefined;
    }
    const [, fileId, step, piece] = match;
    if (fileId === undefined && request.method === "POST") {
      const refusal = refused("start");
      if (refusal !== undefined) {
        return refusal();
      }
      return held("start", request, () => {
        ids += 1;
        const id = uuidOf(ids, 5);
        const body = sentBody(request.body);
        const size = Number(body["size"]);
        uploads.set(id, {
          fileId: id,
          size,
          pieces: new Map(),
          body,
          complete: false,
          removed: false,
        });
        return json(200, {
          _tag: "FileUploadStarted",
          fileId: id,
          pieceSize,
          pieces: Math.ceil(size / pieceSize),
        });
      });
    }
    const upload = fileId === undefined ? undefined : uploads.get(fileId);
    if (upload === undefined || upload.removed) {
      return json(404, { _tag: "FileNotFound", message: "Not found." });
    }
    if (step === undefined && request.method === "DELETE") {
      const refusal = refused("delete");
      if (refusal !== undefined) {
        return refusal();
      }
      upload.removed = true;
      return json(200, { _tag: "FileUploadRemoved", fileId: upload.fileId });
    }
    if (step === "pieces" && request.method === "PUT") {
      const number = Number(piece);
      const refusal = refused(`piece:${String(number)}`);
      if (refusal !== undefined) {
        return refusal();
      }
      return held(`piece:${String(number)}`, request, () => {
        upload.pieces.set(number, request.bytes ?? new Uint8Array(0));
        // The kind the server reads from piece 1's bytes, here from the name.
        const name = String(upload.body["name"]);
        const kind = name.endsWith(".png") ? "png" : name.endsWith(".jpg") ? "jpeg" : null;
        return json(200, { _tag: "FilePieceStored", piece: number, kind });
      });
    }
    if (step === "preview" && request.method === "PUT") {
      const refusal = refused("preview");
      if (refusal !== undefined) {
        return refusal();
      }
      return held("preview", request, () => {
        upload.preview = request.bytes ?? new Uint8Array(0);
        return json(200, { _tag: "FilePreviewStored", fileId: upload.fileId });
      });
    }
    if (step === "complete" && request.method === "POST") {
      upload.complete = true;
      const name = String(upload.body["name"]);
      return json(200, {
        _tag: "FileUploadCompleted",
        file: {
          id: upload.fileId,
          name,
          size: upload.size,
          kind: name.endsWith(".png") ? "png" : null,
          width: null,
          height: null,
          hasPreview: upload.preview !== undefined,
        },
      });
    }
    return undefined;
  };

  return {
    route,
    uploads,
    hold: (key: string) => holding.add(key),
    release: (key: string) => {
      holding.delete(key);
      for (const resume of holds.get(key) ?? []) {
        resume();
      }
      holds.delete(key);
    },
    /** Answers the next request of `key` with `answer` instead. */
    refuseNext: (key: string, answer: () => Response | Promise<Response>) => {
      const queue = refusals.get(key) ?? [];
      queue.push(answer);
      refusals.set(key, queue);
    },
    answerRemoval: (answer: { readonly removed: number; readonly remaining: number }) => {
      removeAnswers.push(answer);
    },
  };
};

/** A phone that makes no preview of a picked image. */
const noPreview = (): Promise<Uint8Array<ArrayBuffer> | null> => Promise.resolve(null);

/** Picked files kept in memory, read a range at a time as the phone reads them. */
const memoryFiles = () => {
  const contents = new Map<string, Uint8Array>();
  const reads: Array<{ readonly uri: string; readonly offset: number; readonly length: number }> =
    [];
  const discarded: Array<string> = [];
  const previewsMade: Array<string> = [];
  let previewAnswer: () => Promise<Uint8Array<ArrayBuffer> | null> = noPreview;
  const pick = (
    name: string,
    bytes: Uint8Array | string,
    extra: Partial<PickedFile> = {},
  ): PickedFile => {
    const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
    const uri = `file:///picked/${String(contents.size)}/${encodeURIComponent(name)}`;
    contents.set(uri, data);
    return {
      uri,
      name,
      size: data.length,
      mimeType: null,
      width: null,
      height: null,
      isImage: false,
      ...extra,
    };
  };
  const platform: FilePlatform["upload"] = {
    readBytes: (uri, offset, length) => {
      reads.push({ uri, offset, length });
      const data = contents.get(uri);
      if (data === undefined) {
        return Promise.reject(new Error("Gone."));
      }
      return Promise.resolve(Uint8Array.from(data.subarray(offset, offset + length)));
    },
    discardPicked: (uri) => {
      discarded.push(uri);
      contents.delete(uri);
    },
    makeImagePreview: (uri) => {
      previewsMade.push(uri);
      return previewAnswer();
    },
  };
  return {
    pick,
    platform,
    reads,
    contents,
    discarded,
    previewsMade,
    /** What the next previews made answer. */
    answerPreviews: (answer: () => Promise<Uint8Array<ArrayBuffer> | null>) => {
      previewAnswer = answer;
    },
  };
};

/** Downloads kept in memory, by place, with switches to hold one. */
const memoryTransfer = () => {
  const saved = new Map<string, Uint8Array>();
  const served = new Map<string, Uint8Array>();
  const asked: Array<{ readonly request: FileReadRequest; readonly place: DownloadPlace }> = [];
  const removed: Array<string> = [];
  /** Sizes the file system says, by local address, in place of the bytes' own length. */
  const sizes = new Map<string, number>();
  let wipes = 0;
  /** What each Clear local cache was told to keep. */
  const downloadWipes: Array<ReadonlySet<string>> = [];
  let holding = false;
  const held: Array<() => void> = [];
  const platform: FileTransferPlatform = {
    download: async (request, downloadPlace) => {
      asked.push({ request, place: downloadPlace });
      if (holding) {
        await new Promise<void>((resolve) => {
          held.push(resolve);
        });
      }
      const bytes = served.get(request.url);
      if (bytes === undefined) {
        throw new Error("response has status 404");
      }
      const uri = `file:///cache/zeke-files/${downloadPlace.folders.join("/")}/${downloadPlace.fileName}`;
      saved.set(uri, bytes);
      return uri;
    },
    readHead: (uri, length) =>
      Promise.resolve((saved.get(uri) ?? new Uint8Array(0)).slice(0, length)),
    remove: (uri) => {
      removed.push(uri);
      saved.delete(uri);
      return Promise.resolve();
    },
    wipe: () => {
      wipes += 1;
      saved.clear();
      return Promise.resolve();
    },
    wipeDownloads: (keep) => {
      downloadWipes.push(keep);
      for (const uri of saved.keys()) {
        if (!keep.has(uri)) {
          saved.delete(uri);
        }
      }
      return Promise.resolve();
    },
    exists: (uri) => saved.has(uri),
    size: (uri) => sizes.get(uri) ?? saved.get(uri)?.length ?? 0,
  };
  return {
    platform,
    saved,
    sizes,
    served,
    asked,
    removed,
    wipes: () => wipes,
    downloadWipes,
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
      for (const resume of held.splice(0)) {
        resume();
      }
    },
  };
};

/** A PNG's first bytes, saying `width` by `height` in its header. */
const pngHeader = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
};

/** Waits past the eviction a landed read plans on a later task. */
const afterEviction = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 5);
  });

/** Settles promises until `check` holds. */
const until = async (check: () => boolean) => {
  for (let round = 0; round < 50 && !check(); round += 1) {
    await settle();
  }
  expect(check()).toBe(true);
};

const setup = async (
  options: { readonly cache?: Awaited<ReturnType<typeof openCacheDb>> } = {},
) => {
  const server = fileServer();
  const memory = memoryFiles();
  const transfer = memoryTransfer();
  const chat = await chatSetup({
    routes: server.route,
    files: { upload: memory.platform, transfer: transfer.platform },
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  });
  // The channel's box, as its screen holds it open.
  const closePlace = chat.uploads.openPlace(place);
  const staged = () => uploadsIn(chat.uploads.getSnapshot(), place);
  const only = (): StagedUpload => {
    const [upload] = staged();
    if (upload === undefined) {
      throw new Error("No file is attached.");
    }
    return upload;
  };
  const fileRequests = (prefix: string) =>
    chat.requests.filter((request) =>
      `${request.method} ${request.url.slice(serverOrigin.length)}`.startsWith(prefix),
    );
  return { ...chat, server, memory, transfer, staged, only, fileRequests, closePlace };
};

const filesPath = `${generalPath}/files`;

type Env = Awaited<ReturnType<typeof setup>>;

const pickedPhoto = (env: Env, header = pngHeader(4032, 3024)) =>
  env.memory.pick("photo.jpg", header, { isImage: true, width: 4032, height: 3024 });
/** The file steps asked, by method and last path part, only piece 1 of the pieces. */
const steps = (env: Env) =>
  env
    .fileRequests(`POST ${filesPath}`)
    .concat(env.fileRequests(`PUT ${filesPath}`))
    .toSorted((one, two) => env.requests.indexOf(one) - env.requests.indexOf(two))
    .map(({ method, url }) => `${method} ${url.split("/").at(-1) ?? ""}`)
    .filter((step) => !/^PUT \d+$/.test(step) || step === "PUT 1");

/** The refusal of a send to an archived channel: a message "Not sent". */
const archived = () => json(403, { _tag: "ChannelArchived", message: "Archived." });

/** A large file with no picture, `mib` MiB as its message says. */
const largeFileOf = (n: number, mib: number): MessageFile => ({
  id: uuidOf(90 + n, 5),
  name: `film-${String(n)}.mov`,
  size: mib * 1024 * 1024,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
});

/** A small picture with a saved preview. */
const previewedOf = (n: number): MessageFile => ({
  id: uuidOf(1000 + n, 5),
  name: "photo.png",
  size: 900,
  kind: "png",
  width: 64,
  height: 36,
  hasPreview: true,
});

const picked = (name: string, size: number): PickedFile => ({
  uri: `file:///p/${name}`,
  name,
  size,
  mimeType: null,
  width: null,
  height: null,
  isImage: false,
});

describe("checking picked files", () => {
  it("refuses empty, too large, program and unnamed files before any upload, and keeps to 10 a message", () => {
    const check = checkPickedFiles(
      [
        picked("empty.txt", 0),
        picked("huge.mov", maxFileSize + 1),
        picked("setup.EXE", 10),
        picked("...", 10),
        picked("notes.txt", 10),
      ],
      0,
    );
    expect(check.accepted.map(({ cleanName }) => cleanName)).toEqual(["notes.txt"]);
    expect(check.problems).toEqual([
      "empty.txt is empty.",
      "huge.mov is 1.1 GB. The most is 1 GB.",
      "setup.EXE: Programs can't be sent.",
      "A file's name can't be used. Rename it and try again.",
    ]);
    const many = checkPickedFiles(
      Array.from({ length: 4 }, (_, index) => picked(`photo-${String(index)}.jpg`, 5)),
      8,
    );
    expect(many.accepted).toHaveLength(2);
    expect(many.problems).toEqual(["A message holds at most 10 files, so 2 files weren't added."]);
    // A name is cleaned as the server takes it: no direction trick, no path.
    expect(checkPickedFiles([picked("a/b/photo‮gpj.png", 3)], 0).accepted[0]?.cleanName).toBe(
      "photogpj.png",
    );
  });

  it("refuses a program by its first bytes, and starts nothing for refused files", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    const program = env.memory.pick("tool.dat", new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2]));
    const empty = env.memory.pick("empty.txt", "");
    const result = await env.uploads.add(place, [program, empty]);
    expect(result.problems).toEqual(["empty.txt is empty.", "tool.dat: Programs can't be sent."]);
    expect(env.staged()).toEqual([]);
    expect(env.fileRequests(`POST ${filesPath}`)).toEqual([]);
  });
});

describe("uploading in pieces", () => {
  it("sends each piece's bytes as the server sized them, with progress, then completes", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.hold("piece:2");
    const file = env.memory.pick("chart.png", "0123456789", {
      isImage: true,
      width: 1200,
      height: 800,
    });
    await env.uploads.add(place, [file]);
    await until(() => env.only().stored === 4);
    expect(env.only()).toMatchObject({ status: "uploading", name: "chart.png", size: 10 });
    env.server.release("piece:2");
    await until(() => env.only().status === "ready");
    expect(env.only()).toMatchObject({ stored: 10, problem: null });
    expect(env.only().file).toMatchObject({ name: "chart.png", size: 10, kind: "png" });

    const [start] = env.fileRequests(`POST ${filesPath}`);
    const startBody = sentBody(start?.body);
    expect(startBody).toMatchObject({ name: "chart.png", size: 10, width: 1200, height: 800 });
    expect(String(startBody["installationId"])).toMatch(/^[0-9a-f-]{36}$/);
    const pieces = env.fileRequests(`PUT ${filesPath}`);
    expect(pieces.map(({ url }) => url.split("/").at(-1))).toEqual(["1", "2", "3"]);
    expect(pieces.map(({ bytes }) => new TextDecoder().decode(bytes))).toEqual([
      "0123",
      "4567",
      "89",
    ]);
    for (const piece of pieces) {
      expect(piece.headers).toMatchObject({
        "content-type": "application/octet-stream",
        authorization: "Bearer ada-token",
        origin: "zeke-mobile:/",
      });
    }
    expect(env.fileRequests(`POST ${filesPath}`).at(-1)?.url).toMatch(/\/complete$/);
    // The session never rides in an address.
    expect(env.requests.some(({ url }) => url.includes("ada-token"))).toBe(false);
  });

  it("cancels: aborts the piece on its way and removes the upload, giving back its slot", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.hold("piece:1");
    await env.uploads.add(place, [env.memory.pick("big.mov", "0123456789")]);
    await until(() => env.fileRequests(`PUT ${filesPath}`).length === 1);
    const [piece] = env.fileRequests(`PUT ${filesPath}`);
    env.uploads.remove(env.only().id);
    expect(env.staged()).toEqual([]);
    expect(piece?.signal?.aborted).toBe(true);
    await settle();
    const [removal] = env.fileRequests(`DELETE ${filesPath}`);
    expect(removal?.url).toBe(`${serverOrigin}${filesPath}/${uuidOf(1, 5)}`);
    expect(removal?.headers["authorization"]).toBe("Bearer ada-token");
    expect(env.server.uploads.get(uuidOf(1, 5))?.removed).toBe(true);
    expect(env.fileRequests(`POST ${filesPath}/${uuidOf(1, 5)}/complete`)).toEqual([]);
  });

  it("pauses on a lost connection and goes on from the next piece when the room connects", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.refuseNext("piece:2", () => {
      throw new TypeError("Network request failed");
    });
    await env.uploads.add(place, [env.memory.pick("notes.txt", "0123456789")]);
    await until(() => env.only().status === "failed");
    expect(env.only()).toMatchObject({
      problem: "Upload paused. You're offline.",
      canRetry: true,
      stored: 4,
    });
    env.hub.setStatus("offline");
    env.hub.setStatus("connected");
    await until(() => env.only().status === "ready");
    expect(
      env.fileRequests(`POST ${filesPath}`).filter(({ url }) => url.endsWith("/files")),
    ).toHaveLength(1);
    expect(env.fileRequests(`PUT ${filesPath}`).map(({ url }) => url.split("/").at(-1))).toEqual([
      "1",
      "2",
      "2",
      "3",
    ]);
  });

  it("waits for Retry after a refusal that can clear, and says one that cannot", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.refuseNext("start", () =>
      json(409, { _tag: "TooManyOpenUploads", message: "Too many." }),
    );
    await env.uploads.add(place, [env.memory.pick("a.txt", "abc")]);
    await until(() => env.only().status === "failed");
    expect(env.only().problem).toBe(
      "You have 20 files waiting to be sent. Send or remove some, then try again.",
    );
    expect(env.only().canRetry).toBe(true);
    env.uploads.retry(env.only().id);
    await until(() => env.only().status === "ready");

    env.server.refuseNext("piece:1", () =>
      json(400, { _tag: "FileTypeBlocked", message: "Programs can't be sent." }),
    );
    await env.uploads.add(place, [env.memory.pick("b.txt", "abc")]);
    await until(() => env.staged()[1]?.status === "blocked");
    expect(env.staged()[1]).toMatchObject({ problem: "Programs can't be sent.", canRetry: false });
    // The server removed it already: Remove sends nothing more.
    env.uploads.remove(env.staged()[1]?.id ?? "");
    await settle();
    expect(env.fileRequests(`DELETE ${filesPath}`)).toEqual([]);
  });

  it("starts a new upload once when the server no longer holds the old one", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.refuseNext("piece:2", () => json(404, { _tag: "FileNotFound", message: "Gone." }));
    await env.uploads.add(place, [env.memory.pick("notes.txt", "0123456789")]);
    await until(() => env.only().status === "ready");
    expect(env.only().file?.id).toBe(uuidOf(2, 5));
    expect(env.fileRequests(`DELETE ${filesPath}`).map(({ url }) => url)).toEqual([
      `${serverOrigin}${filesPath}/${uuidOf(1, 5)}`,
    ]);
  });
});

describe("previews of uploaded images", () => {
  it("stores a bounded preview of a photo before completing it", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    const preview = Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3]);
    env.memory.answerPreviews(() => Promise.resolve(preview));
    const file = pickedPhoto(env);
    await env.uploads.add(place, [file]);
    await until(() => env.only().status === "ready");
    expect(env.memory.previewsMade).toEqual([file.uri]);
    expect(steps(env)).toEqual(["POST files", "PUT 1", "PUT preview", "POST complete"]);
    expect(env.server.uploads.get(uuidOf(1, 5))?.preview).toEqual(preview);
    expect(env.only().file?.hasPreview).toBe(true);
  });

  it("completes without a preview when none can be made or stored", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.memory.answerPreviews(() => Promise.reject(new Error("Could not decode.")));
    await env.uploads.add(place, [pickedPhoto(env)]);
    await until(() => env.only().status === "ready");
    expect(env.fileRequests(`PUT ${filesPath}/${uuidOf(1, 5)}/preview`)).toEqual([]);
    expect(env.only().file?.hasPreview).toBe(false);

    // A preview the server refuses is not asked again; the file still completes.
    env.uploads.remove(env.only().id);
    env.memory.answerPreviews(() => Promise.resolve(Uint8Array.from([0xff, 0xd8, 0xff])));
    env.server.refuseNext("preview", () =>
      json(409, { _tag: "TooManyFileWrites", message: "Too many writes." }),
    );
    await env.uploads.add(place, [pickedPhoto(env)]);
    await until(() => env.only().status === "ready");
    expect(env.fileRequests(`PUT ${filesPath}/${uuidOf(2, 5)}/preview`)).toHaveLength(1);
    expect(env.fileRequests(`POST ${filesPath}/${uuidOf(2, 5)}/complete`)).toHaveLength(1);
  });

  it("makes none for a file that is not an image kind, or one whose header says too large a picture", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.memory.answerPreviews(() => Promise.resolve(Uint8Array.from([0xff, 0xd8, 0xff])));
    await env.uploads.add(place, [
      env.memory.pick("photo.heic", pngHeader(400, 300), {
        isImage: true,
        width: 400,
        height: 300,
      }),
      pickedPhoto(env, pngHeader(60_000, 60_000)),
      env.memory.pick("notes.png", pngHeader(40, 30)),
    ]);
    await until(() => env.staged().every(({ status }) => status === "ready"));
    expect(env.memory.previewsMade).toEqual([]);
    expect(
      env.fileRequests(`PUT ${filesPath}`).filter(({ url }) => url.endsWith("/preview")),
    ).toEqual([]);
  });

  it("stops at once when the file is removed while its preview is stored", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.memory.answerPreviews(() => Promise.resolve(Uint8Array.from([0xff, 0xd8, 0xff])));
    env.server.hold("preview");
    await env.uploads.add(place, [pickedPhoto(env)]);
    await until(() => env.fileRequests(`PUT ${filesPath}/${uuidOf(1, 5)}/preview`).length === 1);
    const [request] = env.fileRequests(`PUT ${filesPath}/${uuidOf(1, 5)}/preview`);
    env.uploads.remove(env.only().id);
    expect(request?.signal?.aborted).toBe(true);
    env.server.release("preview");
    await settle();
    expect(env.fileRequests(`POST ${filesPath}/${uuidOf(1, 5)}/complete`)).toEqual([]);
    expect(env.fileRequests(`DELETE ${filesPath}`)).toHaveLength(1);
  });

  it("stops when the session ends while the preview is stored", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.memory.answerPreviews(() => Promise.resolve(Uint8Array.from([0xff, 0xd8, 0xff])));
    env.server.refuseNext("preview", () =>
      json(401, { _tag: "Unauthorized", message: "Sign in again." }),
    );
    await env.uploads.add(place, [pickedPhoto(env)]);
    await until(() => env.only().status === "failed");
    expect(env.sessionEnded).toEqual([adaInAcme.accountId]);
    expect(env.fileRequests(`POST ${filesPath}/${uuidOf(1, 5)}/complete`)).toEqual([]);
  });
});

describe("sending files", () => {
  it("sends files alone, and only once every file is ready", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.hold("piece:1");
    await env.uploads.add(place, [env.memory.pick("photo.png", "abc")]);
    expect(env.uploads.takeReady(place)).toEqual({
      ok: false,
      problem: "Wait for your files to finish uploading.",
    });
    env.server.release("piece:1");
    await until(() => env.only().status === "ready");

    // A refused send puts the files back in the box.
    const first = env.uploads.takeReady(place);
    if (!first.ok) {
      throw new Error(first.problem);
    }
    expect(env.staged()).toEqual([]);
    first.restore();
    expect(env.staged()).toHaveLength(1);

    const taken = env.uploads.takeReady(place);
    if (!taken.ok) {
      throw new Error(taken.problem);
    }
    const queued = await env.queue.enqueue({
      channelId: generalChannel.id,
      text: "",
      parentMessageId: null,
      alsoInChannel: false,
      files: taken.files,
    });
    expect(queued.ok).toBe(true);
    await until(() => env.asked(`POST ${generalPath}/messages`).length === 1);
    const body = sentBody(env.asked(`POST ${generalPath}/messages`)[0]?.body);
    expect(body).toMatchObject({ text: "", fileIds: [uuidOf(1, 5)] });
    // Sending clears the box without removing the sent file.
    expect(env.staged()).toEqual([]);
    expect(env.fileRequests(`DELETE ${filesPath}`)).toEqual([]);

    expect(
      await env.queue.enqueue({
        channelId: generalChannel.id,
        text: "  ",
        parentMessageId: null,
        alsoInChannel: false,
      }),
    ).toEqual({ ok: false, problem: "Write something first." });
  });

  it("keeps a queued message's files in the cache, to send and to keep from removal", async () => {
    const cache = await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));
    expect(await cache.schemaVersion()).toBe(cacheMigrations.length);
    const file: MessageFile = {
      id: uuidOf(9, 5),
      name: "plan.pdf",
      size: 10,
      kind: null,
      width: null,
      height: null,
      hasPreview: false,
      media: { kind: "pdf", pages: 2 },
    };
    await cache.enqueueMessage(adaInAcme.accountId, {
      clientMessageId: uuidOf(1, 9),
      workspaceId: acmeWorkspace.id,
      channelId: generalChannel.id,
      body: "",
      parentMessageId: null,
      broadcastToChannel: false,
      createdAt: 1,
      files: [file],
    });
    await cache.enqueueMessage(adaInAcme.accountId, {
      clientMessageId: uuidOf(2, 9),
      workspaceId: acmeWorkspace.id,
      channelId: generalChannel.id,
      body: "Text only",
      parentMessageId: null,
      broadcastToChannel: false,
      createdAt: 2,
    });
    const rows = await cache.listQueuedMessages(adaInAcme.accountId);
    expect(rows.map(({ files }) => files)).toEqual([[file], []]);
  });
});

describe("cleaning up uploads not sent", () => {
  it("removes every attached file with the old session when the workspace or account changes", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    await env.uploads.add(place, [env.memory.pick("ready.txt", "abc")]);
    await until(() => env.only().status === "ready");
    env.server.hold("start");
    await env.uploads.add(place, [env.memory.pick("starting.txt", "abcdef")]);
    await until(() => env.server.uploads.size === 1 && env.staged().length === 2);
    env.hub.bind({
      accountId: adaInAcme.accountId,
      workspaceId: designWorkspace.id,
      token: "ada-token",
    });
    expect(env.uploads.getSnapshot().uploads).toEqual([]);
    await settle();
    expect(
      env
        .fileRequests(`DELETE ${filesPath}`)
        .map(({ url, headers }) => [url, headers["authorization"]]),
    ).toEqual([[`${serverOrigin}${filesPath}/${uuidOf(1, 5)}`, "Bearer ada-token"]]);
    // The start that answers after the switch gives its slot straight back.
    env.server.release("start");
    await until(() => env.fileRequests(`DELETE ${filesPath}`).length === 2);
    expect(env.server.uploads.get(uuidOf(2, 5))?.removed).toBe(true);
    expect(env.fileRequests(`PUT ${filesPath}/${uuidOf(2, 5)}`)).toEqual([]);
  });

  it("removes a box's files when the box is left, and keeps a new token's files", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    await env.uploads.add(place, [env.memory.pick("a.txt", "abc")]);
    await until(() => env.only().status === "ready");
    env.hub.bind({ ...adaInAcme, token: "ada-token-2" });
    expect(env.staged()).toHaveLength(1);
    env.uploads.discardPlace(place);
    expect(env.staged()).toEqual([]);
    await settle();
    const [removal] = env.fileRequests(`DELETE ${filesPath}`);
    expect(removal?.headers["authorization"]).toBe("Bearer ada-token-2");
  });

  it("at each sign-in, removes what a crash left, keeping queued messages' files, before any upload starts", async () => {
    const cache = await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));
    const kept = uuidOf(30, 5);
    await cache.enqueueMessage(adaInAcme.accountId, {
      clientMessageId: uuidOf(1, 9),
      workspaceId: designWorkspace.id,
      channelId: generalChannel.id,
      body: "",
      parentMessageId: null,
      broadcastToChannel: false,
      createdAt: 1,
      files: [
        {
          id: kept,
          name: "a.txt",
          size: 1,
          kind: null,
          width: null,
          height: null,
          hasPreview: false,
        },
      ],
    });
    const env = await setup({ cache });
    env.server.answerRemoval({ removed: 50, remaining: 3 });
    env.server.answerRemoval({ removed: 3, remaining: 0 });
    env.server.hold("remove");
    env.hub.setStatus("offline");
    env.hub.bind(adaInAcme);
    await until(() => env.fileRequests("POST /api/me/unsent-uploads/remove").length === 1);
    await env.uploads.add(place, [env.memory.pick("new.txt", "abc")]);
    await settle();
    // No upload starts while the removal could still take it.
    expect(env.fileRequests(`POST ${filesPath}`)).toEqual([]);
    env.server.release("remove");
    await until(() => env.only().status === "ready");
    const removals = env.fileRequests("POST /api/me/unsent-uploads/remove");
    expect(removals).toHaveLength(2);
    const installationId = await cache.getDeviceMeta(deviceMetaKeys.installationId);
    expect(installationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    for (const removal of removals) {
      expect(sentBody(removal.body)).toEqual({ installationId, keep: [kept] });
      expect(removal.headers["authorization"]).toBe("Bearer ada-token");
    }
    expect(sentBody(env.fileRequests(`POST ${filesPath}`)[0]?.body)["installationId"]).toBe(
      installationId,
    );

    // Another workspace of the same account asks nothing again; a new sign-in does.
    env.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await env.uploads.swept();
    expect(env.fileRequests("POST /api/me/unsent-uploads/remove")).toHaveLength(2);
    env.hub.bind(null);
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    expect(env.fileRequests("POST /api/me/unsent-uploads/remove")).toHaveLength(3);

    // The same installation keeps its id across launches.
    const relaunched = await setup({ cache });
    relaunched.hub.bind(adaInAcme);
    await relaunched.uploads.swept();
    expect(
      sentBody(relaunched.fileRequests("POST /api/me/unsent-uploads/remove")[0]?.body)[
        "installationId"
      ],
    ).toBe(installationId);
  });

  it("removes nothing at sign-in when the queued messages cannot be read", async () => {
    const real = await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));
    let locked = true;
    const cache: typeof real = {
      ...real,
      listQueuedMessages: (accountId) =>
        locked
          ? Promise.reject(new Error("The cache is locked."))
          : real.listQueuedMessages(accountId),
    };
    const env = await setup({ cache });
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    expect(env.fileRequests("POST /api/me/unsent-uploads/remove")).toEqual([]);
    // Uploads still run; the removal is asked again at the account's next binding.
    await env.uploads.add(place, [env.memory.pick("a.txt", "abc")]);
    await until(() => env.only().status === "ready");
    locked = false;
    env.hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await env.uploads.swept();
    expect(env.fileRequests("POST /api/me/unsent-uploads/remove")).toHaveLength(1);
  });

  it("removes a discarded message's uploads with its own session, giving back their slots", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    await env.uploads.add(place, [env.memory.pick("a.txt", "abc"), env.memory.pick("b.txt", "de")]);
    await until(() => env.staged().every(({ status }) => status === "ready"));
    const taken = env.uploads.takeReady(place);
    if (!taken.ok) {
      throw new Error(taken.problem);
    }
    env.server.refuseNext("message", archived);
    const queued = await env.queue.enqueue({
      channelId: generalChannel.id,
      text: "",
      parentMessageId: null,
      alsoInChannel: false,
      files: taken.files,
    });
    if (!queued.ok) {
      throw new Error(queued.problem);
    }
    taken.sent();
    await until(() => env.queue.getSnapshot().entries[0]?.status === "failed");
    expect(env.fileRequests(`DELETE ${filesPath}`)).toEqual([]);
    await env.queue.discard(queued.value.clientMessageId);
    await settle();
    expect(env.queue.getSnapshot().entries).toEqual([]);
    expect(
      env
        .fileRequests(`DELETE ${filesPath}`)
        .map(({ url, headers }) => [url, headers["authorization"]]),
    ).toEqual([
      [`${serverOrigin}${filesPath}/${uuidOf(1, 5)}`, "Bearer ada-token"],
      [`${serverOrigin}${filesPath}/${uuidOf(2, 5)}`, "Bearer ada-token"],
    ]);
    expect(await env.cache.listQueuedMessages(adaInAcme.accountId)).toEqual([]);

    // A text-only message removes nothing; a removal with no answer is left to the next sweep.
    env.server.refuseNext("message", archived);
    const textOnly = await env.queue.enqueue({
      channelId: generalChannel.id,
      text: "Hello",
      parentMessageId: null,
      alsoInChannel: false,
    });
    if (!textOnly.ok) {
      throw new Error(textOnly.problem);
    }
    await until(() => env.queue.getSnapshot().entries[0]?.status === "failed");
    await env.queue.discard(textOnly.value.clientMessageId);
    await settle();
    expect(env.fileRequests(`DELETE ${filesPath}`)).toHaveLength(2);

    await env.uploads.add(place, [env.memory.pick("c.txt", "abc")]);
    await until(() => env.only().status === "ready");
    const more = env.uploads.takeReady(place);
    if (!more.ok) {
      throw new Error(more.problem);
    }
    env.server.refuseNext("message", archived);
    const offline = await env.queue.enqueue({
      channelId: generalChannel.id,
      text: "",
      parentMessageId: null,
      alsoInChannel: false,
      files: more.files,
    });
    if (!offline.ok) {
      throw new Error(offline.problem);
    }
    await until(() => env.queue.getSnapshot().entries[0]?.status === "failed");
    env.server.refuseNext("delete", () => Promise.reject(new TypeError("Network request failed")));
    await env.queue.discard(offline.value.clientMessageId);
    await settle();
    expect(env.queue.getSnapshot().entries).toEqual([]);
    expect(env.fileRequests(`DELETE ${filesPath}`)).toHaveLength(3);
  });
});

describe("reading files onto the phone", () => {
  const photo: MessageFile = {
    id: uuidOf(70, 5),
    name: "photo.png",
    size: 900,
    kind: "png",
    width: 1600,
    height: 900,
    hasPreview: true,
  };

  it("keeps each download at a checked place with a safe name", () => {
    const account = { accountId: adaInAcme.accountId, workspaceId: acmeWorkspace.id };
    expect(downloadPlaceOf(account, { id: photo.id, name: "../../Library/x.db" }, "file")).toEqual({
      folders: [adaInAcme.accountId, acmeWorkspace.id, photo.id],
      fileName: "x.db",
    });
    expect(downloadPlaceOf(account, photo, "preview")?.fileName).toBe(".preview");
    // A file named `preview` never lands on its own preview: no safe name starts with a dot.
    expect(downloadPlaceOf(account, { id: photo.id, name: "preview" }, "file")?.fileName).toBe(
      "preview",
    );
    expect(downloadPlaceOf(account, { id: photo.id, name: ".preview" }, "file")?.fileName).toBe(
      "preview",
    );
    expect(downloadPlaceOf({ ...account, accountId: "../ada" }, photo, "file")).toBeUndefined();
    expect(downloadPlaceOf({ ...account, workspaceId: ".." }, photo, "file")).toBeUndefined();
    expect(downloadPlaceOf(account, { id: "../../x", name: "a" }, "file")).toBeUndefined();
    for (const [name, safe] of [
      ["..", "file"],
      [".hidden", "hidden"],
      ["a:b\\c.txt", "c.txt"],
      ["\u0000‮", "file"],
      [`${"x".repeat(300)}.pdf`, `${"x".repeat(116)}.pdf`],
    ] as const) {
      expect({ name, safe: safeFileName(name) }).toEqual({ name, safe });
    }
    expect(extensionBadge("Report.final.PDF")).toBe("PDF");
    expect(extensionBadge("README")).toBe("FILE");
  });

  it("clamps the uploader's claimed size, and draws only what its own header bounds", () => {
    expect(tileSizeOf({ width: 1600, height: 900 })).toEqual({ width: 240, height: 135 });
    expect(tileSizeOf({ width: 100, height: 4000 })).toEqual({ width: 80, height: 240 });
    expect(tileSizeOf({ width: null, height: 900 })).toEqual({ width: 240, height: 240 });
    expect(tileSizeOf({ width: maxImageSide + 1, height: 2 })).toEqual({ width: 240, height: 240 });
    expect(tileSizeOf({ width: 0, height: -5 })).toEqual({ width: 240, height: 240 });
    expect(mayDecode({ width: 2048, height: 2048 }, "preview")).toBe(true);
    expect(mayDecode({ width: 2049, height: 2048 }, "preview")).toBe(false);
    expect(mayDecode({ width: 7000, height: 7000 }, "image")).toBe(true);
    expect(mayDecode({ width: 70_000, height: 1 }, "image")).toBe(false);
    expect(mayDecode(null, "image")).toBe(false);
    expect(fileViewOf(photo)).toEqual({ kind: "tile", source: "preview" });
    expect(fileViewOf({ ...photo, hasPreview: false, size: 3_000_000 })).toEqual({
      kind: "picture",
    });
    expect(fileViewOf({ ...photo, kind: null, name: "logo.svg" })).toEqual({
      kind: "card",
      source: null,
    });
  });

  it("downloads with the session in a header, and refuses a picture its header says is too large", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    const previewUrl = `${serverOrigin}${filesPath}/${photo.id}/preview`;
    env.transfer.served.set(previewUrl, pngHeader(640, 360));
    const read = await env.files.picture(generalChannel.id, photo, "tile-preview");
    expect(read).toEqual({
      ok: true,
      uri: `file:///cache/zeke-files/${adaInAcme.accountId}/${acmeWorkspace.id}/${photo.id}/.preview`,
    });
    const [first] = env.transfer.asked;
    expect(first?.request).toEqual({
      url: previewUrl,
      headers: { origin: "zeke-mobile:/", authorization: "Bearer ada-token" },
    });
    // Asked again, it answers what was read.
    await env.files.picture(generalChannel.id, photo, "tile-preview");
    expect(env.transfer.asked).toHaveLength(1);

    const bomb = { ...photo, id: uuidOf(71, 5), hasPreview: false, size: 100 };
    env.transfer.served.set(
      `${serverOrigin}${filesPath}/${bomb.id}?media=1`,
      pngHeader(60_000, 60_000),
    );
    expect(await env.files.picture(generalChannel.id, bomb, "tile-image")).toEqual({
      ok: false,
      problem: "This picture is too large to show here.",
      canRetry: false,
      tooLarge: true,
    });
    expect(await env.files.picture(generalChannel.id, bomb, "large")).toMatchObject({ ok: false });

    const missing = { ...photo, id: uuidOf(72, 5) };
    expect(await env.files.download(generalChannel.id, missing)).toEqual({
      ok: false,
      problem: "Zeke couldn't download this file. Try again.",
      canRetry: true,
    });
  });

  it("wipes downloads on a switch, and never keeps one that lands after it", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await settle();
    const wipesBefore = env.transfer.wipes();
    env.transfer.served.set(`${serverOrigin}${filesPath}/${photo.id}?media=1`, pngHeader(10, 10));
    env.transfer.hold();
    const reading = env.files.download(generalChannel.id, photo);
    await until(() => env.transfer.asked.length === 1);
    env.hub.bind({ accountId: "bramUser02", workspaceId: acmeWorkspace.id, token: "bram-token" });
    env.transfer.release();
    expect(await reading).toMatchObject({ ok: false, canRetry: false });
    expect(env.transfer.wipes()).toBe(wipesBefore + 1);
    expect(env.transfer.saved.size).toBe(0);
    expect(env.transfer.removed).toHaveLength(1);
    env.hub.bind(null);
    await settle();
    expect(env.transfer.wipes()).toBe(wipesBefore + 2);
    expect(await env.files.download(generalChannel.id, photo)).toMatchObject({ ok: false });
  });
  it("clears unheld downloads for Clear local cache, keeping held files and the pickers' copies", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    const [a, b] = [largeFileOf(21, 1), largeFileOf(22, 1)];
    for (const file of [a, b]) {
      env.transfer.served.set(`${serverOrigin}${filesPath}/${file.id}?media=1`, Uint8Array.of(1));
    }
    const shown = await env.files.download(generalChannel.id, a);
    const unheld = await env.files.download(generalChannel.id, b);
    if (!shown.ok || !unheld.ok) {
      throw new Error("A download failed.");
    }
    const release = env.files.hold(shown.uri);
    const attached = env.memory.pick("notes.txt", "abc");
    await env.uploads.add(place, [attached]);
    const wipesBefore = env.transfer.wipes();

    await env.files.clearDownloads();

    expect(env.transfer.downloadWipes.map((keep) => [...keep])).toEqual([[shown.uri]]);
    expect(env.transfer.wipes()).toBe(wipesBefore);
    expect([...env.transfer.saved.keys()]).toEqual([shown.uri]);
    // The attached file's copy stays, and its upload goes on.
    expect(env.memory.discarded).toEqual([]);
    expect(env.memory.contents.has(attached.uri)).toBe(true);
    await until(() => env.staged().every(({ status }) => status === "ready"));
    // The held file is still read from the phone; the other downloads again.
    const askedBefore = env.transfer.asked.length;
    expect(await env.files.download(generalChannel.id, a)).toEqual(shown);
    expect(env.transfer.asked).toHaveLength(askedBefore);
    expect(await env.files.download(generalChannel.id, b)).toEqual(unheld);
    expect(env.transfer.asked).toHaveLength(askedBefore + 1);
    // The hold still lets go: the file stays while it is still read.
    release();
    await afterEviction();
    expect(env.transfer.saved.has(shown.uri)).toBe(true);

    // A switch still wipes everything.
    env.hub.bind(null);
    await settle();
    expect(env.transfer.wipes()).toBe(wipesBefore + 1);
    expect(env.transfer.saved.size).toBe(0);
  });
});

describe("keeping the phone's memory and cache small", () => {
  it(`runs at most ${String(maxRunningUploads)} uploads at once, the others waiting in order`, async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    env.server.hold("start");
    await env.uploads.add(place, [
      env.memory.pick("one.txt", "abc"),
      env.memory.pick("two.txt", "abc"),
      env.memory.pick("three.txt", "abc"),
    ]);
    await settle();
    const starts = () =>
      env.fileRequests(`POST ${filesPath}`).filter(({ url }) => url.endsWith("/files"));
    expect(starts().map(({ body }) => sentBody(body)["name"])).toEqual(["one.txt", "two.txt"]);
    expect(env.staged().map(({ status }) => status)).toEqual([
      "uploading",
      "uploading",
      "uploading",
    ]);
    env.server.release("start");
    await until(() => env.staged().every(({ status }) => status === "ready"));
    expect(starts().map(({ body }) => sentBody(body)["name"])).toEqual([
      "one.txt",
      "two.txt",
      "three.txt",
    ]);

    // Removing a running upload hands its run to the next waiting.
    env.server.hold("start");
    const thread = { ...place, parentMessageId: uuidOf(1, 7) };
    const closeThread = env.uploads.openPlace(thread);
    await env.uploads.add(thread, [
      env.memory.pick("four.txt", "abc"),
      env.memory.pick("five.txt", "abc"),
      env.memory.pick("six.txt", "abc"),
    ]);
    await settle();
    expect(starts()).toHaveLength(5);
    const [four] = uploadsIn(env.uploads.getSnapshot(), thread);
    env.uploads.remove(four?.id ?? "");
    await settle();
    expect(starts().map(({ body }) => sentBody(body)["name"])).toContain("six.txt");
    env.server.release("start");
    closeThread();
  });

  it("deletes the picker's copy once a file is removed, refused, or its message queued", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    const empty = env.memory.pick("empty.txt", "");
    const removed = env.memory.pick("removed.txt", "abc");
    const sent = env.memory.pick("sent.png", "abc");
    await env.uploads.add(place, [empty, removed, sent]);
    // A refused file's copy goes at once; the attached ones stay to be read.
    expect(env.memory.discarded).toEqual([empty.uri]);
    await until(() => env.staged().every(({ status }) => status === "ready"));
    env.uploads.remove(env.staged()[0]?.id ?? "");
    expect(env.memory.discarded).toEqual([empty.uri, removed.uri]);

    // A refused send puts the file back with its copy, for its thumbnail.
    const refused = env.uploads.takeReady(place);
    if (!refused.ok) {
      throw new Error(refused.problem);
    }
    refused.restore();
    expect(env.memory.discarded).toEqual([empty.uri, removed.uri]);
    expect(env.staged()).toHaveLength(1);

    const taken = env.uploads.takeReady(place);
    if (!taken.ok) {
      throw new Error(taken.problem);
    }
    taken.sent();
    // Once only, and no removal on the server: the message holds the file.
    taken.restore();
    expect(env.memory.discarded).toEqual([empty.uri, removed.uri, sent.uri]);
    expect(env.staged()).toEqual([]);
    await settle();
    expect(env.fileRequests(`DELETE ${filesPath}`)).toHaveLength(1);
  });

  it("puts nothing back after a switch: the taken uploads go with the session they were taken in", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    const file = env.memory.pick("a.txt", "abc");
    await env.uploads.add(place, [file]);
    await until(() => env.only().status === "ready");
    const taken = env.uploads.takeReady(place);
    if (!taken.ok) {
      throw new Error(taken.problem);
    }
    env.hub.bind({ accountId: "bramUser02", workspaceId: acmeWorkspace.id, token: "bram-token" });
    taken.restore();
    expect(env.uploads.getSnapshot().uploads).toEqual([]);
    expect(env.memory.discarded).toEqual([file.uri]);
    await settle();
    expect(
      env
        .fileRequests(`DELETE ${filesPath}`)
        .map(({ url, headers }) => [url, headers["authorization"]]),
    ).toEqual([[`${serverOrigin}${filesPath}/${uuidOf(1, 5)}`, "Bearer ada-token"]]);
  });

  it("keeps a box's files while another screen has it open, and adds nothing to a closed box", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    await env.uploads.swept();
    await env.uploads.add(place, [env.memory.pick("a.txt", "abc")]);
    await until(() => env.only().status === "ready");
    // A search result opened over the same channel, then closed.
    const closeSecond = env.uploads.openPlace(place);
    closeSecond();
    closeSecond();
    expect(env.staged()).toHaveLength(1);
    env.closePlace();
    expect(env.staged()).toEqual([]);
    await settle();
    expect(env.fileRequests(`DELETE ${filesPath}`)).toHaveLength(1);

    // A pick that lands after its box closed is not added, and its copy goes.
    const late = env.memory.pick("late.txt", "abc");
    expect(await env.uploads.add(place, [late])).toEqual({ problems: [] });
    expect(env.staged()).toEqual([]);
    expect(env.memory.discarded).toContain(late.uri);
    await settle();
    expect(
      env.fileRequests(`POST ${filesPath}`).filter(({ url }) => url.endsWith("/files")),
    ).toHaveLength(1);
  });

  it("reads cached messages again after the upgrade, and a queued row's unreadable files as none", async () => {
    const database = new DatabaseSync(":memory:");
    // A file from before the upgrade that keeps whole files (version 3).
    database.exec(`${cacheMigrations.slice(0, 2).join(";\n")}; PRAGMA user_version = 2;`);
    database.exec(
      `INSERT INTO messages (account_id, workspace_id, channel_id, sequence, message_id, position, payload)
       VALUES ('ada', 'w1', 'c1', 1, 'm1', 1, '{"files":[{"name":"old.png"}]}')`,
    );
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect(await cache.schemaVersion()).toBe(cacheMigrations.length);
    expect(database.prepare("SELECT count(*) AS count FROM messages").get()).toEqual({ count: 0 });

    await cache.enqueueMessage("ada", {
      clientMessageId: uuidOf(1, 9),
      workspaceId: acmeWorkspace.id,
      channelId: generalChannel.id,
      body: "Hello",
      parentMessageId: null,
      broadcastToChannel: false,
      createdAt: 1,
    });
    database.exec("UPDATE offline_queue SET files = 'not json'");
    const [row] = await cache.listQueuedMessages("ada");
    expect(row).toMatchObject({ body: "Hello", files: [] });
  });

  it("downloads again a file iOS removed from the cache, or one that would not draw", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    const photo: MessageFile = {
      id: uuidOf(80, 5),
      name: "photo.png",
      size: 900,
      kind: "png",
      width: 640,
      height: 360,
      hasPreview: true,
    };
    env.transfer.served.set(`${serverOrigin}${filesPath}/${photo.id}/preview`, pngHeader(64, 36));
    const first = await env.files.picture(generalChannel.id, photo, "tile-preview");
    expect(first.ok).toBe(true);
    // Its verdict is remembered with the read: no second look at its header.
    await env.files.picture(generalChannel.id, photo, "tile-preview");
    expect(env.transfer.asked).toHaveLength(1);

    env.transfer.saved.clear();
    expect(await env.files.picture(generalChannel.id, photo, "tile-preview")).toEqual(first);
    expect(env.transfer.asked).toHaveLength(2);

    env.files.forget(photo);
    await env.files.picture(generalChannel.id, photo, "tile-preview");
    expect(env.transfer.asked).toHaveLength(3);
  });

  it("refuses a picture its claims already say is too large, before any download", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    const huge: MessageFile = {
      id: uuidOf(81, 5),
      name: "pano.png",
      size: 2000,
      kind: "png",
      width: 20_000,
      height: 20_000,
      hasPreview: true,
    };
    expect(await env.files.picture(generalChannel.id, huge, "large")).toMatchObject({
      ok: false,
      tooLarge: true,
    });
    expect(env.transfer.asked).toEqual([]);
    expect(claimedTooLarge({ width: 10_000, height: 10_000, size: 10 }, "image")).toBe(false);
    expect(claimedTooLarge({ width: 10_001, height: 10_000, size: 10 }, "image")).toBe(true);
    expect(claimedTooLarge({ width: null, height: null, size: 101 * 1024 * 1024 }, "image")).toBe(
      true,
    );
    expect(claimedTooLarge({ width: null, height: null, size: 101 * 1024 * 1024 }, "preview")).toBe(
      false,
    );
  });

  it("keeps downloads within their byte budget, removing the least recently used from the disk", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    const [a, b, c] = [largeFileOf(1, 40), largeFileOf(2, 40), largeFileOf(3, 40)];
    for (const file of [a, b, c]) {
      env.transfer.served.set(`${serverOrigin}${filesPath}/${file.id}?media=1`, Uint8Array.of(1));
    }
    // The budget counts the size the file system says.
    for (const file of [a, b, c]) {
      env.transfer.sizes.set(
        `file:///cache/zeke-files/${adaInAcme.accountId}/${acmeWorkspace.id}/${file.id}/${file.name}`,
        file.size,
      );
    }
    const download = async (file: MessageFile) => {
      const read = await env.files.download(generalChannel.id, file);
      if (!read.ok) {
        throw new Error(read.problem);
      }
      return read.uri;
    };
    const aUri = await download(a);
    const bUri = await download(b);
    // Used again: `b` is now the least recently used.
    await download(a);
    await afterEviction();
    expect(env.transfer.removed).toEqual([]);
    expect(3 * a.size).toBeGreaterThan(maxDownloadBytes);
    const cUri = await download(c);
    await afterEviction();
    expect(env.transfer.removed).toEqual([bUri]);
    expect(env.transfer.saved.has(aUri)).toBe(true);
    expect(env.transfer.saved.has(cUri)).toBe(true);
    // An evicted file downloads again when asked.
    const asked = env.transfer.asked.length;
    await download(b);
    expect(env.transfer.asked).toHaveLength(asked + 1);
    await afterEviction();
    expect(env.transfer.removed).toEqual([bUri, aUri]);
  });

  it("never removes a file held on screen or open, and removes it once let go", async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    const [a, b] = [largeFileOf(11, 60), largeFileOf(12, 60)];
    for (const file of [a, b]) {
      env.transfer.served.set(`${serverOrigin}${filesPath}/${file.id}?media=1`, Uint8Array.of(1));
      env.transfer.sizes.set(
        `file:///cache/zeke-files/${adaInAcme.accountId}/${acmeWorkspace.id}/${file.id}/${file.name}`,
        file.size,
      );
    }
    const first = await env.files.download(generalChannel.id, a);
    if (!first.ok) {
      throw new Error(first.problem);
    }
    const releaseA = env.files.hold(first.uri);
    const second = await env.files.download(generalChannel.id, b);
    if (!second.ok) {
      throw new Error(second.problem);
    }
    // Held in the task the read answered: before the eviction it planned.
    const releaseB = env.files.hold(second.uri);
    await afterEviction();
    expect(env.transfer.removed).toEqual([]);
    releaseA();
    releaseA();
    await afterEviction();
    expect(env.transfer.removed).toEqual([first.uri]);
    releaseB();
    await afterEviction();
    expect(env.transfer.removed).toEqual([first.uri]);
  });

  it(`keeps at most ${String(rememberedReads)} downloads, and removes a forgotten one from the disk`, async () => {
    const env = await setup();
    env.hub.bind(adaInAcme);
    const uris: Array<string> = [];
    for (let n = 0; n <= rememberedReads; n += 1) {
      const file = previewedOf(n);
      env.transfer.served.set(`${serverOrigin}${filesPath}/${file.id}/preview`, pngHeader(64, 36));
      const read = await env.files.picture(generalChannel.id, file, "tile-preview");
      if (!read.ok) {
        throw new Error(read.problem);
      }
      uris.push(read.uri);
    }
    await afterEviction();
    expect(env.transfer.removed).toEqual([uris[0]]);

    // A picture that would not draw is forgotten and removed, unless it is still on screen.
    const last = previewedOf(rememberedReads);
    const release = env.files.hold(uris[rememberedReads] ?? "");
    env.files.forget(last);
    expect(env.transfer.removed).toEqual([uris[0]]);
    release();
    expect(env.transfer.removed).toEqual([uris[0], uris[rememberedReads]]);
    const before = previewedOf(rememberedReads - 1);
    env.files.forget(before);
    expect(env.transfer.removed).toEqual([
      uris[0],
      uris[rememberedReads],
      uris[rememberedReads - 1],
    ]);
  });

  it("opens HTML and SVG in the share sheet, never in Quick Look's WebKit", () => {
    for (const name of ["page.html", "PAGE.HTM", "logo.svg", "a/b/icon.SVGZ", "doc.xhtml"]) {
      expect({ name, share: opensInShareSheet(`file:///cache/zeke-files/${name}`) }).toEqual({
        name,
        share: true,
      });
    }
    for (const name of ["report.pdf", "photo.png", "html", "svg.txt", ".preview"]) {
      expect({ name, share: opensInShareSheet(name) }).toEqual({ name, share: false });
    }
  });
});
