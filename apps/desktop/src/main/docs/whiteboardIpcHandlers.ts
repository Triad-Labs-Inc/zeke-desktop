import { Doc, whiteboardCardsMaxTargets } from "@zeke/shared";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { whiteboardCardPartMaxLength } from "@zeke/shared/whiteboard";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import {
  boardCardMaxParts,
  boardNotDuplicated,
  boardNotExported,
  type WhiteboardChannel,
} from "../../whiteboardIpc.ts";
import { BoardCards } from "./BoardCards.ts";
import { BoardExport } from "./BoardExport.ts";
import { Docs } from "./Docs.ts";
import { Uuid, Workspace } from "./docsIpc.ts";

/** The window's calls about whiteboards, without Electron (`index.ts` registers them). */

const Part = Schema.optionalKey(
  Schema.String.check(Schema.isMaxLength(whiteboardCardPartMaxLength)),
);

const decodeCards = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    sources: Schema.Array(
      Schema.Union([
        Schema.Struct({ kind: Schema.Literals(["doc", "slides", "sheets"]), docId: Uuid }),
        Schema.Struct({ kind: Schema.Literal("message"), channelId: Uuid, messageId: Uuid }),
      ]),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(whiteboardCardsMaxTargets)),
  }),
);

const partsOf = <P extends Schema.Top>(part: P) =>
  Schema.Array(part).check(Schema.isMinLength(1), Schema.isMaxLength(boardCardMaxParts));

const decodeParts = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      ...Workspace,
      viewId: Uuid,
      kind: Schema.Literal("slides"),
      docId: Uuid,
      parts: partsOf(Schema.Struct({ slideId: Part })),
    }),
    Schema.Struct({
      ...Workspace,
      viewId: Uuid,
      kind: Schema.Literal("sheets"),
      docId: Uuid,
      parts: partsOf(Schema.Struct({ sheetId: Part, range: Part, chartId: Part })),
    }),
  ]),
);

const decodeView = Schema.decodeUnknownOption(Schema.Struct({ viewId: Uuid }));

const decodeLink = Schema.decodeUnknownOption(
  Schema.Struct({
    workspaceId: Workspace.workspaceId,
    link: Schema.String.check(Schema.isMaxLength(1_000)),
  }),
);

const decodeDuplicate = Schema.decodeUnknownOption(
  Schema.Struct({
    ...Workspace,
    docId: Uuid,
    title: Schema.String,
    update: Schema.Uint8Array.check(
      Schema.makeFilter((bytes: Uint8Array) => bytes.byteLength <= 2 * docMaxEncodedBytes),
    ),
  }),
);

/** A PDF page's side in inches: what Chromium prints, and no less than a card. */
const PageSide = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0.5),
  Schema.isLessThanOrEqualTo(200),
);

const decodePicture = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.String,
    format: Schema.Literals(["png", "pdf"]),
    png: Schema.Uint8Array,
    page: Schema.Struct({ width: PageSide, height: PageSide }),
  }),
);

const encodeDoc = Schema.encodeSync(Doc);

/** Answers `act` on a decoded call, or `refusal` after saying it was not valid. */
const onValid = <I, A, R>(
  request: Option.Option<I>,
  refusal: R,
  act: (request: I) => Effect.Effect<A>,
): Effect.Effect<A | R> =>
  Option.isSome(request)
    ? act(request.value)
    : Effect.logWarning("The window sent a whiteboard call that is not valid.").pipe(
        Effect.as(refusal),
      );

const notDone = (message: string) => ({ status: "error", message }) as const;

export const makeWhiteboardIpcHandlers = Effect.gen(function* () {
  const cards = yield* BoardCards;
  const exporting = yield* BoardExport;
  const docs = yield* Docs;
  return {
    [IpcChannel.loadBoardCards]: (input: unknown) =>
      onValid(decodeCards(input), [], (request) => cards.load(request)),
    [IpcChannel.loadBoardCardParts]: (input: unknown) =>
      onValid(decodeParts(input), { status: "failed" } as const, (request) =>
        cards.loadParts(request),
      ),
    [IpcChannel.leaveBoardCards]: (input: unknown) =>
      onValid(decodeView(input), undefined, ({ viewId }) => cards.leave(viewId)),
    [IpcChannel.readBoardLink]: (input: unknown) =>
      onValid(decodeLink(input), null, ({ workspaceId, link }) =>
        cards.readLink(workspaceId, link),
      ),
    [IpcChannel.duplicateWhiteboard]: (input: unknown) =>
      onValid(decodeDuplicate(input), notDone(boardNotDuplicated), (board) =>
        docs.duplicateWhiteboard(board).pipe(
          Effect.map((answer) =>
            answer.status === "error"
              ? answer
              : ({
                  status: "done",
                  value: { ...answer.value, doc: encodeDoc(answer.value.doc) },
                } as const),
          ),
        ),
      ),
    [IpcChannel.saveBoardPicture]: (input: unknown) =>
      onValid(decodePicture(input), notDone(boardNotExported), (request) =>
        exporting.save(request),
      ),
  } as const satisfies Record<WhiteboardChannel, (input: unknown) => Effect.Effect<unknown>>;
});

export type WhiteboardIpcHandlers = Effect.Success<typeof makeWhiteboardIpcHandlers>;
