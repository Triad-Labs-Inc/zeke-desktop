import { slideOpsGuide } from "@zeke/shared/agentSpaceEditing";
import { studioSlideElementFields } from "@zeke/shared/studioSlideElementRules";
import { defineAgentTool } from "../agentTool.ts";
import {
  alsoReadField,
  editHints,
  editRules,
  giveIdsBack,
  opsField,
  renameField,
} from "./spaceEdits.ts";

const objects = JSON.stringify(studioSlideElementFields);

export const editSlides = defineAgentTool({
  name: "edit_slides",
  title: "Edit slides",
  description: `Change a deck in one of the person's Spaces or in their Personal: its slides, what is on them, or its title. ${editRules} First read the slides you change with read_slides, and for each slide and object ${giveIdsBack}`,
  needs: "edit",
  hints: editHints,
  names: { doc: "slides" },
  input: {
    slideOps: opsField(
      `What to change, in order. ${slideOpsGuide} The objects: ${objects} Empty to change only the title.`,
    ),
    alsoRead: alsoReadField("of the objects on a slide you delete."),
    rename: renameField,
  },
  run: ({ edit, doc }, input) => edit(doc, { ...input, ops: input.slideOps, input }),
});
