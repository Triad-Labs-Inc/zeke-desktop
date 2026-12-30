import { docYjsFragmentName } from "@zeke/doc-format";
import { deckToYjsUpdate, readDeckFromYDoc, writeDeckToYDoc } from "@zeke/doc-format/deck";
import { readSpaceDeck, spaceDeckPage } from "@zeke/doc-format/spaceDeckAgents";
import { readSpaceWorkbook, spaceWorkbookPage } from "@zeke/doc-format/spaceWorkbookAgents";
import { readSpaceBoard, studioBoardItemMark } from "@zeke/doc-format/studioBoardAgents";
import { readStudioDocBlocks } from "@zeke/doc-format/studioDocAgents";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  whiteboardItemText,
  writeWhiteboardText,
} from "@zeke/doc-format/whiteboardEditing";
import { studioBoardFromYDoc } from "@zeke/doc-format/whiteboardFile";
import {
  applyWorkbookPatchOpsToYDoc,
  readWorkbookFromYDoc,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
import type { StudioBoardBody } from "@zeke/shared/studioBoards";
import type { StudioSheetPatchOp, StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import {
  defaultStudioSlideTheme,
  type StudioSlide,
  type StudioSlidesDeck,
  studioSlideParagraphsFromPlainText,
} from "@zeke/shared/studioSlides";
import * as Y from "yjs";
import type { makeDocRoomCore } from "../src/docs/docRoomCore.ts";
import { type FakeSocket, frame } from "./testDocRoom.ts";

/** What the tests of agents' changes to a doc share: open copies of it, and reading it as an agent. */

export type RoomCore = ReturnType<typeof makeDocRoomCore>;

const paragraph = (text: string) => {
  const element = new Y.XmlElement("paragraph");
  element.insert(0, [new Y.XmlText(text)]);
  return element;
};

/** Someone's open copy of any doc on `socket`: what they do is sent when they `send`. */
const openYDoc = (core: RoomCore, socket: FakeSocket, now: () => number) => {
  const doc = new Y.Doc();
  const waiting: Array<Uint8Array> = [];
  let read = 0;
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "room") waiting.push(update);
  });
  const copy = {
    doc,
    clientId: doc.clientID,
    /** Takes in what the room sent since the last time. */
    receive: () => {
      for (const sent of socket.frames.slice(read)) {
        if (sent.kind === "SyncStep2" || sent.kind === "Update") {
          Y.applyUpdate(doc, sent.update, "room");
        }
      }
      read = socket.frames.length;
    },
    send: () => {
      for (const update of waiting.splice(0)) {
        core.receive(socket, frame({ kind: "Update", clientSeq: 1, update }), now());
      }
    },
  };
  core.receive(socket, frame({ kind: "SyncStep1", stateVector: Y.encodeStateVector(doc) }), now());
  copy.receive();
  return copy;
};

/** Someone's open copy of a prose doc. */
export const openCopy = (core: RoomCore, socket: FakeSocket, now: () => number) => {
  const copy = openYDoc(core, socket, now);
  const { doc } = copy;
  const fragment = doc.getXmlFragment(docYjsFragmentName);
  return {
    ...copy,
    write: (...texts: ReadonlyArray<string>) => {
      doc.transact(() => fragment.insert(fragment.length, texts.map(paragraph)));
      copy.send();
    },
    textAt: (at: number): Y.XmlText => {
      const block = fragment.get(at);
      const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
      if (!(text instanceof Y.XmlText)) throw new Error(`There is no text at ${at}.`);
      return text;
    },
    texts: () =>
      fragment.toArray().map((block) => {
        const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
        return text instanceof Y.XmlText ? text.toJSON() : "";
      }),
  };
};

/** What each item of a board says, by its id. */
const textsOf = (body: StudioBoardBody): Readonly<Record<string, unknown>> =>
  Object.fromEntries(body.items.map((item) => [item.id, item["text"]]));

/** Someone's open copy of a whiteboard. */
export const openBoardCopy = (core: RoomCore, socket: FakeSocket, now: () => number) => {
  const copy = openYDoc(core, socket, now);
  const { doc } = copy;
  return {
    ...copy,
    add: (id: string, text: string, x = 0) => {
      const box = [x, 0, 148, 148] as const;
      addWhiteboardItems(doc, [{ id, type: "sticky", text, color: "yellow", box }]);
    },
    say: (id: string, text: string) => {
      const stored = whiteboardItemText(doc, id);
      if (stored === undefined) throw new Error(`There is no text on ${id}.`);
      writeWhiteboardText(stored, text);
    },
    move: (id: string, dx: number, dy: number) => moveWhiteboardItems(doc, [id], dx, dy),
    remove: (id: string) => deleteWhiteboardItems(doc, [id]),
    texts: () => textsOf(studioBoardFromYDoc(doc)),
  };
};

/** What an agent read of a whiteboard, as a request says it, and what is on it. */
export const readBoardAs = (title: string, update: Uint8Array) => {
  const body = readSpaceBoard(update);
  return {
    texts: textsOf(body),
    title,
    items: body.items.map((item) => ({ id: item.id, mark: studioBoardItemMark(item) })),
    stateVector: Y.encodeStateVectorFromUpdate(update),
  };
};

/** A slide `id` with one text on it, `<id>-text`. */
export const slideSaying = (id: string, text: string): StudioSlide => ({
  id,
  elements: [
    {
      id: `${id}-text`,
      kind: "text",
      x: 0,
      y: 0,
      width: 400,
      height: 100,
      paragraphs: studioSlideParagraphsFromPlainText(text),
    },
  ],
});

/** What each slide's first text says, by the slide's id, in order. */
const deckTexts = ({ slides }: StudioSlidesDeck): Readonly<Record<string, string>> =>
  Object.fromEntries(
    slides.map(({ id, elements: [first] }) => [
      id,
      first?.kind === "text"
        ? first.paragraphs.flatMap(({ runs }) => runs.map(({ text }) => text)).join("")
        : "",
    ]),
  );

/** Someone's open copy of a deck. */
export const openDeckCopy = (core: RoomCore, socket: FakeSocket, now: () => number) => {
  const copy = openYDoc(core, socket, now);
  const { doc } = copy;
  const edit = (change: (slides: ReadonlyArray<StudioSlide>) => ReadonlyArray<StudioSlide>) => {
    const before = readDeckFromYDoc(doc);
    writeDeckToYDoc(doc, { ...before, slides: change(before.slides) }, before);
  };
  return {
    ...copy,
    edit,
    start: (ids: ReadonlyArray<string>) =>
      Y.applyUpdate(
        doc,
        deckToYjsUpdate({
          schemaVersion: 2,
          width: 1280,
          height: 720,
          theme: defaultStudioSlideTheme,
          slides: ids.map((id) => slideSaying(id, id)),
        }),
      ),
    add: (id: string, text: string) => edit((slides) => [...slides, slideSaying(id, text)]),
    say: (id: string, text: string) =>
      edit((slides) =>
        slides.map((slide) => {
          const [first, ...rest] = slide.elements;
          if (slide.id !== id || first?.kind !== "text") return slide;
          const paragraphs = studioSlideParagraphsFromPlainText(text);
          return { ...slide, elements: [{ ...first, paragraphs }, ...rest] };
        }),
      ),
    remove: (id: string) => edit((slides) => slides.filter((slide) => slide.id !== id)),
    texts: () => deckTexts(readDeckFromYDoc(doc)),
  };
};

/** What each sheet says in A1, by the sheet's id, in order. */
const workbookTexts = ({ sheets }: StudioSheetsWorkbook): Readonly<Record<string, string>> =>
  Object.fromEntries(sheets.map(({ sheetId, cells }) => [sheetId, cells["A1"]?.input ?? ""]));

/** Someone's open copy of a workbook. */
export const openWorkbookCopy = (core: RoomCore, socket: FakeSocket, now: () => number) => {
  const copy = openYDoc(core, socket, now);
  const { doc } = copy;
  const edit = (...ops: ReadonlyArray<StudioSheetPatchOp>) => {
    const answer = applyWorkbookPatchOpsToYDoc(doc, ops);
    if (!answer.ok) throw new Error(answer.message);
  };
  return {
    ...copy,
    edit,
    start: (ids: ReadonlyArray<string>) =>
      Y.applyUpdate(
        doc,
        workbookToYjsUpdate({
          schemaVersion: 1,
          sheets: ids.map((id, index) => ({
            sheetId: id,
            name: `Sheet ${id}`,
            index,
            cells: { A1: { input: id } },
          })),
          namedRanges: [],
          charts: [],
        }),
      ),
    add: (id: string, text: string) =>
      edit({ op: "add_sheet", sheetId: id, name: id, cells: { A1: { input: text } } }),
    say: (id: string, text: string) =>
      edit({ op: "set_cell", sheetId: id, cell: "A1", input: text }),
    remove: (id: string) => edit({ op: "delete_sheet", sheetId: id }),
    texts: () => workbookTexts(readWorkbookFromYDoc(doc)),
  };
};

const seenAs = (title: string, update: Uint8Array, marks: ReadonlyMap<string, string>) => ({
  title,
  parts: [...marks].map(([id, mark]) => ({ id, mark })),
  stateVector: Y.encodeStateVectorFromUpdate(update),
});

/** What an agent read of a deck, as a request says it, and what is in it. */
export const readDeckAs = (title: string, update: Uint8Array) => {
  const read = readSpaceDeck(update);
  return {
    texts: deckTexts(read.deck),
    ...seenAs(title, update, spaceDeckPage(read).marks),
  };
};

/** The same of a workbook. */
export const readWorkbookAs = (title: string, update: Uint8Array) => {
  const read = readSpaceWorkbook(update);
  const { workbook } = read;
  const marks = new Map(
    workbook.sheets.flatMap(({ sheetId }) => [
      ...spaceWorkbookPage(read, { sheet: sheetId }).marks,
    ]),
  );
  return { texts: workbookTexts(workbook), ...seenAs(title, update, marks) };
};

/** What an agent read of the doc, as a request says it, and the ids of its blocks. */
export const readAs = (title: string, update: Uint8Array) => {
  const first = readStudioDocBlocks({ title, update });
  const blocks = [...first.blocks];
  for (let page = 2; page <= first.pages; page += 1) {
    blocks.push(...readStudioDocBlocks({ title, update }, { page }).blocks);
  }
  return {
    ids: blocks.map(({ id }) => id),
    texts: blocks.map(({ markdown }) => markdown),
    title,
    blocks: blocks.map(({ id, mark }) => ({ id, mark: mark ?? "" })),
    stateVector: Y.encodeStateVectorFromUpdate(update),
  };
};
