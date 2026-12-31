import {
  collectReferencedSlideAssetIds,
  studioMaxElementsPerSlide,
  studioMaxSlides,
  type StudioSlide,
  type StudioSlideElement,
  studioSlideParagraphsFromPlainText,
  type StudioSlidesDeck,
  validateStudioSlidesDeck,
} from "@zeke/shared/studioSlides";
import {
  isPlainObject,
  isSafeIdString,
  validateSlideElement,
} from "@zeke/shared/studioSlidesElementValidation";
import { contentMark } from "./contentMark.ts";
import { randomUuid } from "./randomUuid.ts";
import type { SpaceOpProblem } from "./spaceAgentCalls.ts";

/**
 * An agent's edits of a deck: a list of plain operations applied to the deck
 * as it is now, all of them or none. A slide and an object keep their ids,
 * new ones get random ids, and a picture can only be one the deck shows
 * already: a file's id from anywhere else is refused.
 */

export const maxSpaceOps = 200;
const maxProblems = 20;

type Json = Readonly<Record<string, unknown>>;

/** What tells whether a slide's own title, notes and background changed since an agent saw them. */
export const deckSlideMark = ({ title, notes, background, layout }: StudioSlide): string =>
  contentMark({ title, notes, background, layout });

/** The same of an object on a slide. */
export const deckElementMark = (element: StudioSlideElement): string => contentMark(element);

class OpProblem extends Error {
  readonly code: SpaceOpProblem["code"];
  readonly changedIds: ReadonlyArray<string>;
  constructor(
    code: SpaceOpProblem["code"],
    message: string,
    changedIds: ReadonlyArray<string> = [],
  ) {
    super(message);
    this.code = code;
    this.changedIds = changedIds;
  }
}

const wrong = (message: string) => new OpProblem("invalid_payload", message);

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

const checkKeys = (op: Json, allowed: ReadonlyArray<string>) => {
  const unknown = Object.keys(op).find((key) => key !== "op" && !allowed.includes(key));
  if (unknown !== undefined) {
    throw wrong(`${shown(unknown)} is not a field of this operation: ${allowed.join(", ")}.`);
  }
};

export type SpaceDeckDraft =
  | {
      readonly ok: true;
      readonly deck: StudioSlidesDeck;
      /** The id each slide or object an operation named got in the deck. */
      readonly ids: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<SpaceOpProblem> };

class DeckDraft {
  slides: Array<StudioSlide>;
  readonly #deck: StudioSlidesDeck;
  readonly #seen: ReadonlyMap<string, string>;
  /** The marks of what the deck held as the call came. */
  readonly #marks = new Map<string, string>();
  readonly #isUnread: (id: string) => boolean;
  readonly #isVersioned: boolean;
  readonly #assetIds: ReadonlySet<string>;
  readonly ids = new Map<string, string>();

  constructor(
    deck: StudioSlidesDeck,
    seen: ReadonlyMap<string, string>,
    isUnread: (id: string) => boolean,
    isVersioned: boolean,
  ) {
    this.#deck = deck;
    this.slides = [...deck.slides];
    this.#seen = seen;
    this.#isUnread = isUnread;
    this.#isVersioned = isVersioned;
    this.#assetIds = collectReferencedSlideAssetIds(deck);
    for (const slide of deck.slides) {
      this.#marks.set(slide.id, deckSlideMark(slide));
      for (const element of slide.elements) this.#marks.set(element.id, deckElementMark(element));
    }
  }

  /** Refuses to write over what the agent did not read as it is now, without saying what that is. */
  #checkSeen(ids: ReadonlyArray<string>) {
    const changed: Array<string> = [];
    const unread: Array<string> = [];
    for (const id of ids) {
      const mark = this.#marks.get(id);
      if (mark === undefined || this.#seen.get(id) === mark) continue;
      (this.#seen.has(id) ? changed : unread).push(id);
    }
    const isOne = changed.length + unread.length === 1;
    const again = `Read ${isOne ? "it" : "them"} again, keep what others wrote, and if your change still makes sense, send it again.`;
    if (changed.length > 0) {
      throw new OpProblem(
        "version_conflict",
        `${changed.slice(0, 8).map(shown).join(", ")} changed since you read ${isOne ? "it" : "them"}. ${again}`,
        changed,
      );
    }
    if (unread.length > 0) {
      throw new OpProblem(
        "version_conflict",
        `There is no record of you reading ${unread.slice(0, 8).map(shown).join(", ")}. ${again}`,
      );
    }
  }

  #missing(what: string, id: string): OpProblem {
    const wasSeen = this.#seen.has(id);
    return new OpProblem(
      wasSeen ? "version_conflict" : "not_found",
      wasSeen
        ? `${shown(id)} is not in the deck any more. Read the deck again.`
        : `There is no ${what} ${shown(id)}. Use an id from the deck as you read it, or the id an earlier operation of this call gave one it added.`,
      wasSeen ? [id] : [],
    );
  }

  #slideAt(ref: unknown): number {
    if (typeof ref !== "string") throw wrong(`slide must be a slide's id, not ${shown(ref)}.`);
    const id = this.ids.get(ref) ?? ref;
    const index = this.slides.findIndex((slide) => slide.id === id);
    if (index < 0) throw this.#missing("slide", id);
    return index;
  }

  #elementAt(ref: unknown): readonly [slide: number, element: number] {
    if (typeof ref !== "string") throw wrong(`element must be an object's id, not ${shown(ref)}.`);
    const id = this.ids.get(ref) ?? ref;
    for (const [at, slide] of this.slides.entries()) {
      const index = slide.elements.findIndex((element) => element.id === id);
      if (index >= 0) return [at, index];
    }
    throw this.#missing("object", id);
  }

  #place(after: unknown, otherwise: number): number {
    if (after === undefined) return otherwise;
    return after === null ? 0 : this.#slideAt(after) + 1;
  }

  /** A new id, which later operations may call by the one the agent made up. */
  #newId(prefix: string, given: unknown): string {
    const id = `${prefix}-${randomUuid()}`;
    if (given === undefined) return id;
    if (!isSafeIdString(given) || given.length > 64) {
      throw wrong(`id must be 1 to 64 plain characters, not ${shown(given)}.`);
    }
    if (this.ids.has(given) || this.#marks.has(given)) {
      throw wrong(`The id ${shown(given)} is taken. Give each one you add another.`);
    }
    this.ids.set(given, id);
    return id;
  }

  /** The slide as a deck may hold it: Studio's own rules, and no picture the deck does not show. */
  #checkedSlide(slide: StudioSlide | Json): StudioSlide {
    const checked = validateStudioSlidesDeck(
      { ...this.#deck, slides: [slide] },
      { assetIds: this.#assetIds },
    );
    if (checked.ok) return checked.value.slides[0]!;
    const issue = checked.issues[0]!;
    if (issue.code === "unauthorized_asset") throw this.#foreignPicture();
    throw new OpProblem(
      issue.code,
      `${issue.path.replace(/^slides\[0\]\.?/, "")}: ${issue.message}`,
    );
  }

  #foreignPicture(): OpProblem {
    return wrong(
      "assetId must be of a picture this deck shows already. You can't add new pictures.",
    );
  }

  #checkedElement(raw: Json, slideAt: number): StudioSlideElement {
    const { text, ...rest } = raw;
    const element =
      raw["kind"] === "text" && raw["paragraphs"] === undefined && typeof text === "string"
        ? { ...rest, paragraphs: studioSlideParagraphsFromPlainText(text) }
        : raw;
    const issues: Array<{ path: string; code: string; message: string }> = [];
    const others = this.slides.flatMap((slide, at) =>
      slide.elements.filter((each) => at !== slideAt || each.id !== raw["id"]),
    );
    const checked = validateSlideElement(element, "element", {
      push: (path, code, message) => issues.push({ path, code, message }),
      seenElementIds: new Set(),
      seenInlineChartIds: new Set(
        others.flatMap((each) =>
          each.kind === "chart" && each.chart !== undefined ? [each.chart.id] : [],
        ),
      ),
      pendingChartRefs: [],
      options: { assetIds: this.#assetIds },
    });
    const [issue] = issues;
    if (issue !== undefined) {
      if (issue.code === "unauthorized_asset") throw this.#foreignPicture();
      const code = issue.code === "limit_exceeded" ? "limit_exceeded" : "invalid_payload";
      throw new OpProblem(code, `${issue.path}: ${issue.message}`);
    }
    if (checked === null) throw wrong("element is not one a slide can hold.");
    return checked;
  }

  #setElements(at: number, elements: ReadonlyArray<StudioSlideElement>) {
    this.slides[at] = { ...this.slides[at]!, elements };
  }

  #addElement(at: number, raw: unknown) {
    if (!isPlainObject(raw)) throw wrong("element must be an object with a kind.");
    const { elements } = this.slides[at]!;
    if (elements.length >= studioMaxElementsPerSlide) {
      throw new OpProblem(
        "limit_exceeded",
        `A slide holds at most ${studioMaxElementsPerSlide} objects.`,
      );
    }
    const id = this.#newId("el", raw["id"]);
    // A chart's own id is one more that nobody else may have.
    const { chart } = raw;
    const own = isPlainObject(chart) ? { chart: { ...chart, id: `chart-${randomUuid()}` } } : {};
    this.#setElements(at, [...elements, this.#checkedElement({ ...raw, ...own, id }, at)]);
  }

  #slideFields(op: Json, slide: Json): Json {
    const next = { ...slide };
    for (const name of ["title", "notes", "background"]) {
      if (op[name] === null) delete next[name];
      else if (op[name] !== undefined) next[name] = op[name];
    }
    return next;
  }

  apply(op: Json): void {
    switch (op["op"]) {
      case "add_slide": {
        checkKeys(op, ["id", "after", "title", "notes", "background", "elements"]);
        if (this.slides.length >= studioMaxSlides) {
          throw new OpProblem("limit_exceeded", `A deck holds at most ${studioMaxSlides} slides.`);
        }
        const place = this.#place(op["after"], this.slides.length);
        const id = this.#newId("slide", op["id"]);
        this.slides.splice(
          place,
          0,
          this.#checkedSlide(this.#slideFields(op, { id, elements: [] })),
        );
        const { elements = [] } = op;
        if (!Array.isArray(elements)) throw wrong("elements must be a list.");
        for (const element of elements) this.#addElement(place, element);
        return;
      }
      case "update_slide": {
        checkKeys(op, ["slide", "title", "notes", "background"]);
        const at = this.#slideAt(op["slide"]);
        const slide = this.slides[at]!;
        this.#checkSeen([slide.id]);
        const { elements, ...own } = slide;
        const checked = this.#checkedSlide(this.#slideFields(op, { ...own, elements: [] }));
        this.slides[at] = { ...checked, elements };
        return;
      }
      case "delete_slide": {
        checkKeys(op, ["slide"]);
        const at = this.#slideAt(op["slide"]);
        const slide = this.slides[at]!;
        const parts = [slide.id, ...slide.elements.map(({ id }) => id)];
        this.#checkSeen(parts);
        if (parts.some(this.#isUnread)) throw this.#newer("slide");
        if (this.slides.length === 1) throw wrong("A deck keeps at least one slide.");
        this.slides.splice(at, 1);
        return;
      }
      case "move_slide": {
        checkKeys(op, ["slide", "after"]);
        const at = this.#slideAt(op["slide"]);
        if (op["after"] === undefined) {
          throw wrong(
            "after must be the id of the slide it goes after, or null for the first place.",
          );
        }
        const slide = this.slides[at]!;
        const after = op["after"] === null ? null : this.#slideAt(op["after"]);
        if (this.#isVersioned) {
          this.#checkSeen([slide.id, ...(after === null ? [] : [this.slides[after]!.id])]);
        }
        if (after === at) return;
        this.slides.splice(at, 1);
        this.slides.splice(this.#place(op["after"], at), 0, slide);
        return;
      }
      case "add_element": {
        checkKeys(op, ["slide", "element"]);
        this.#addElement(this.#slideAt(op["slide"]), op["element"]);
        return;
      }
      case "update_element": {
        checkKeys(op, ["element", "set"]);
        const [at, index] = this.#elementAt(op["element"]);
        const { elements } = this.slides[at]!;
        const element = elements[index]!;
        this.#checkSeen([element.id]);
        const { set } = op;
        if (!isPlainObject(set)) throw wrong("set must be an object with the fields to change.");
        if ("id" in set || "kind" in set) {
          throw wrong("An object keeps its id and kind. Add another and delete this one.");
        }
        const next: Record<string, unknown> = { ...element };
        for (const [name, value] of Object.entries(set)) {
          if (value === null) delete next[name];
          else next[name] = value;
        }
        if (element.kind === "text" && typeof set["text"] === "string") delete next["paragraphs"];
        const checked = this.#checkedElement(next, at);
        this.#setElements(
          at,
          elements.map((each) => (each === element ? checked : each)),
        );
        return;
      }
      case "delete_element": {
        checkKeys(op, ["element"]);
        const [at, index] = this.#elementAt(op["element"]);
        const { elements } = this.slides[at]!;
        const { id } = elements[index]!;
        this.#checkSeen([id]);
        if (this.#isUnread(id)) throw this.#newer("object");
        this.#setElements(
          at,
          elements.filter((each) => each.id !== id),
        );
        return;
      }
      default:
        throw wrong(
          `${shown(op["op"])} is not an operation on a deck: add_slide, update_slide, delete_slide, move_slide, add_element, update_element, delete_element.`,
        );
    }
  }

  #newer(what: string): OpProblem {
    return wrong(
      `This ${what} holds something a newer version of Zeke made, so it can't be deleted from here.`,
    );
  }
}

/**
 * Applies `ops` to `deck`: all of them, or none and why. `seen` holds the
 * marks of the slides and objects as the agent read them, `isVersioned` as in
 * `SpaceDocSeen`; `isUnread` tells which of them hold something this version
 * does not read.
 */
export const applyDeckOps = (
  deck: StudioSlidesDeck,
  ops: ReadonlyArray<unknown>,
  seen: ReadonlyMap<string, string>,
  isUnread: (id: string) => boolean,
  isVersioned = false,
): SpaceDeckDraft => {
  if (ops.length > maxSpaceOps) {
    const message = `One call takes at most ${maxSpaceOps} operations.`;
    return { ok: false, problems: [{ index: null, op: null, code: "limit_exceeded", message }] };
  }
  const draft = new DeckDraft(deck, seen, isUnread, isVersioned);
  const problems: Array<SpaceOpProblem> = [];
  for (const [index, op] of ops.entries()) {
    const name = isPlainObject(op) && typeof op["op"] === "string" ? op["op"].slice(0, 60) : null;
    try {
      if (!isPlainObject(op)) throw wrong("An operation is an object with an op.");
      draft.apply(op);
    } catch (error) {
      if (!(error instanceof OpProblem)) throw error;
      const { code, message, changedIds } = error;
      const changed = changedIds.length === 0 ? {} : { changedIds };
      problems.push({ index, op: name, code, message, ...changed });
      if (problems.length >= maxProblems) break;
    }
  }
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, deck: { ...deck, slides: draft.slides }, ids: Object.fromEntries(draft.ids) };
};
