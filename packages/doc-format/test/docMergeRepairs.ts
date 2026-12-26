import * as Y from "yjs";
import { isRepairClient } from "../src/docMergeClients.ts";

/**
 * What each id of a repair stood for, in every copy of a doc ever looked at.
 * Yjs takes an id it knows for an item it has, so two items under one id would
 * leave two copies different for good, with nothing to tell.
 */
export class RepairIds {
  readonly #itemOf = new Map<string, string>();
  /** Ids that stood for two items. */
  readonly clashes = new Set<string>();

  look(ydoc: Y.Doc): void {
    for (const [client, structs] of ydoc.store.clients) {
      if (!isRepairClient(client)) continue;
      for (const item of structs) {
        // Of what is deleted nothing is left to compare.
        if (!(item instanceof Y.Item) || item.content instanceof Y.ContentDeleted) continue;
        const { content, id, rightOrigin } = item;
        // Yjs joins and splits runs as it goes: compare them character by character.
        const parts: ReadonlyArray<unknown> =
          content instanceof Y.ContentString
            ? content.str.split("")
            : content instanceof Y.ContentFormat
              ? [[content.key, content.value]]
              : content instanceof Y.ContentType
                ? [content.type instanceof Y.XmlElement ? content.type.nodeName : "text"]
                : content.getContent();
        parts.forEach((part, at) => {
          const origin = at === 0 ? item.origin : Y.createID(client, id.clock + at - 1);
          const key = `${client}:${id.clock + at}`;
          const stands = JSON.stringify([part, origin, rightOrigin, item.parentSub]);
          const stood = this.#itemOf.get(key) ?? stands;
          this.#itemOf.set(key, stood);
          if (stood !== stands) this.clashes.add(`${key} is ${stood} and ${stands}`);
        });
      }
    }
  }
}
