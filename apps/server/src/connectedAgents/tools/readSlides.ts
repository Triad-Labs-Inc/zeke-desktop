import { zekeMaxSlidesRead } from "@zeke/shared/agentSpaceReading";
import { z } from "zod";
import { defineAgentTool, givenText } from "../agentTool.ts";
import { pageField, readInSpace } from "./spaceDocs.ts";

export const readSlides = defineAgentTool({
  name: "read_slides",
  title: "Read slides",
  description:
    "Read a deck in one of the person's Spaces or in their Personal as it is now: each slide with its number, ID, title, speaker notes and the objects on it (texts, shapes, tables, charts, pictures) with their IDs, in pages. An ID says which version of it you read, after a `~`: give it back as it is. A slide is 1280 by 720, and one with much on it can go on over two pages.",
  needs: "read",
  names: { doc: "slides" },
  input: {
    page: pageField,
    slides: z
      .array(z.union([z.int().min(1), givenText(200)]))
      .min(1)
      .max(zekeMaxSlidesRead)
      .optional()
      .describe("Only these slides, by number or ID, with their whole text."),
  },
  run: (call, asked) =>
    readInSpace(call, asked.page, ({ readSpaceSlidesPage }, { update }) =>
      readSpaceSlidesPage(update, { ...asked, isVersioned: true }),
    ),
});
