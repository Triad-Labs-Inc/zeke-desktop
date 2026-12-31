import type { SpaceReading } from "@zeke/doc-format/spaceReading";
import { spaceNounOf } from "@zeke/shared/agentSpaceReading";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { Effect } from "effect";
import { z } from "zod";
import { type AgentReads, refuseCall } from "../agentTool.ts";

/** What the four tools that read one doc in a Space share. */

export const pageField = z
  .int()
  .min(1)
  .optional()
  .describe("Which page: 1 unless given. `pages` in the answer is how many there are.");

type Readers = typeof import("@zeke/doc-format/spaceReading");
type Asked = Parameters<AgentReads["spaceDoc"]>;

/**
 * The part of a doc that `read` takes from it, beside what the doc is. `null` from `read` is a
 * sheet that is not there.
 */
export const readInSpace = (
  {
    reads,
    workspace,
    doc,
  }: {
    readonly reads: AgentReads;
    readonly workspace: Asked[0];
    readonly doc: Asked[1];
  },
  page: number | undefined,
  read: (
    readers: Readers,
    state: {
      readonly title: string;
      readonly update: Uint8Array;
      /** The ids of a prose doc's open comments; none for those Zeke shows no comments. */
      readonly openComments: ReadonlySet<string>;
    },
  ) => SpaceReading | null,
) =>
  Effect.gen(function* () {
    const noun = spaceNounOf[doc.docKind];
    const { row, title, formatVersion, update, openComments } = yield* reads.spaceDoc(
      workspace,
      doc,
    );
    if (formatVersion > newestDocFormatVersionOf(doc.docKind)) {
      return yield* refuseCall(
        `A newer version of Zeke made that ${noun}, and this one can't read it yet.`,
      );
    }
    if (update === null) {
      return yield* refuseCall(
        `Only an old copy of that ${noun} is left here, so it can't be read. Tell the person to open it in Zeke.`,
      );
    }
    // Loaded with the first read: the editor's schemas are large.
    const readers = yield* Effect.promise(() => import("@zeke/doc-format/spaceReading"));
    const reading = yield* Effect.try({
      try: () => read(readers, { title, update, openComments }),
      // Never the cause: it could hold what people wrote.
      catch: () => "unreadable" as const,
    }).pipe(
      Effect.catch(() =>
        refuseCall(`That ${noun} holds something this version of Zeke can't read.`),
      ),
    );
    if (reading === null) {
      return yield* refuseCall(
        "There is no sheet with that ID or name in the workbook. Read it without `sheet` for what there is.",
      );
    }
    const { pages } = reading.data;
    if (page !== undefined && typeof pages === "number" && page > pages) {
      return yield* refuseCall(`There is no page ${page}: the last one is ${pages}.`);
    }
    return { [noun]: row, ...reading.data };
  });
