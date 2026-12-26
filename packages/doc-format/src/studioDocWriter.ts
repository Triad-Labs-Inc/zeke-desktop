import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { updateYFragment } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import type { Placed } from "./studioDocCarry.ts";
import { elementsOf, pairElements } from "./studioDocModel.ts";
import { sameValue } from "./yjsEntries.ts";

type YParent = Y.XmlFragment | Y.XmlElement;

/** Writes blocks into a doc's Yjs state, touching only what is not already so. */
export class DocWriter {
  readonly #ydoc: Y.Doc;
  /** Of every block as it was read, or written here since. */
  readonly #elementOf: Map<ProseMirrorNode, Y.XmlElement>;

  /** Adds to `elementOf` what it writes. */
  constructor(ydoc: Y.Doc, elementOf: Map<ProseMirrorNode, Y.XmlElement>) {
    this.#ydoc = ydoc;
    this.#elementOf = elementOf;
  }

  /** Makes `node` a new element at `at` in `parent`. */
  insert(parent: YParent, at: number, node: ProseMirrorNode): Y.XmlElement {
    const element = new Y.XmlElement(node.type.name);
    parent.insert(at, [element]);
    this.#write(element, node);
    return element;
  }

  #write(element: Y.XmlElement, node: ProseMirrorNode) {
    updateYFragment(this.#ydoc, element, node, { mapping: new Map(), isOMark: new Map() });
    this.#elementOf.set(node, element);
    pairElements(node, element, (child, own) => this.#elementOf.set(child, own));
  }

  /**
   * Makes `placed` of the elements `olds`, which stand from `at` on in
   * `parent`. Answers the element of each.
   */
  place(
    parent: YParent,
    at: number,
    olds: ReadonlyArray<Y.XmlElement>,
    placed: ReadonlyArray<Placed>,
  ): ReadonlyArray<Y.XmlElement> {
    let next = 0;
    let index = at;
    const elements = placed.map(({ node, from, children }) => {
      const old = from !== null && from.type === node.type ? this.#elementOf.get(from) : undefined;
      if (old === undefined) {
        index += 1;
        return this.insert(parent, index - 1, node);
      }
      const place = olds.indexOf(old, next);
      if (place === -1) throw new Error("A block took the place of one that is not here.");
      if (place > next) parent.delete(index, place - next);
      next = place + 1;
      index += 1;
      if (from === node || from === null) return old;
      if (children === null) {
        this.#write(old, node);
        return old;
      }
      // Its attributes only: `updateYFragment` would match its children its own way.
      for (const name of Object.keys(node.attrs)) {
        const value: unknown = node.attrs[name];
        if (sameValue(from.attrs[name], value)) continue;
        if (value === null) old.removeAttribute(name);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- typed for text only, but it holds any plain value
        else old.setAttribute(name, value as string);
      }
      this.place(old, 0, elementsOf(old), children);
      this.#elementOf.set(node, old);
      return old;
    });
    if (next < olds.length) parent.delete(index, olds.length - next);
    return elements;
  }
}
