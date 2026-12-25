import {
  type GeneratedUiComponentDefinition,
  generatedUiComponents,
  generatedUiLimits,
  generatedUiPreviewRules,
  type GeneratedUiPropRule,
} from "./generatedUiDefinitions.ts";
import { generatedUiShortcutAnswerId } from "./generatedUi.ts";

/** The examples in the guide; a test checks each one passes. */
export const generatedUiGuideExamples: ReadonlyArray<unknown> = [
  {
    question: "Who should the page speak to first?",
    options: [
      { label: "Small teams", note: "They feel the problem every day" },
      "Teams leaving Slack",
    ],
  },
  {
    root: "card",
    elements: {
      card: { type: "Stack", children: ["title", "when", "goal"] },
      title: { type: "Heading", props: { text: "A few details for the launch" } },
      when: { type: "Date", props: { id: "goLive", label: "Go live on" } },
      goal: { type: "Number", props: { id: "goal", label: "Signup goal", min: 1, optional: true } },
    },
  },
];

const describeProp = (name: string, rule: GeneratedUiPropRule) => {
  if (rule.kind === "boolean") {
    return `${name}=${rule.default}`;
  }
  if (rule.kind === "options") {
    return `${name}[${rule.min}-${rule.max}]`;
  }
  return "optional" in rule ? `${name}?` : name;
};

const describeComponent = ([name, definition]: [string, GeneratedUiComponentDefinition]) => {
  const props = Object.entries(definition.props).map(([prop, rule]) => describeProp(prop, rule));
  const answer = definition.answer === undefined ? "" : ` Answer: ${definition.answer}.`;
  return `- ${name}(${props.join(", ")}): ${definition.about}${answer}`;
};

const { text, code } = generatedUiPreviewRules;

/** How to lay out a question, for an agent's instructions or a tool's description. */
export const generatedUiGuide = `Ask with a short form when it is enough:
${JSON.stringify(generatedUiGuideExamples[0])}
Add "multiple": true to let them pick several. Leave out options for a free-text answer. "Something else…" is offered by itself, so never list it; "other": false removes it. The answer comes back as "answer".

For several questions at once, or other kinds, send a layout: a flat map of elements by key, and the key of the root.
${JSON.stringify(generatedUiGuideExamples[1])}

Components ("?" may be left out, "=" shows the default, "[a-b]" how many):
${Object.entries(generatedUiComponents).map(describeComponent).join("\n")}

Rules:
- id names the answer. Give every question its own. The person's answers come back as one JSON object by id.
- An option is text, or { "label", "note"? }. Labels in one question must look different, because the label is the answer.
- A Compare option also needs a preview: { "kind": "text", "text" } (up to ${text.text.max} characters), { "kind": "code", "code" } (up to ${code.code.max}), or { "kind": "image", "file", "alt"? } for a PNG, JPEG, GIF or WebP. As "file", write its path in your working folder, such as "layout-a.png", also when you made it just now, or the name of a file in this thread's or project's library. "fileId" with "versionNumber" works too. Web addresses don't. A question with a picture goes straight to the person.
- With other, the answer may be the person's own words instead of a label.
- Questions must be answered unless optional is true. An optional one left empty comes back as null, or as [] for MultiChoice.
- If the app cannot draw your layout, the person sees its words and answers all of it in one text, which comes back as "${generatedUiShortcutAnswerId}" and not under your ids.
- Only Stack and Row have children. Use each element once, all reached from the root.
- Send and Skip are always there; don't add buttons. Links, HTML, events, state and expressions are refused.
- Limits: ${generatedUiLimits.elements} elements, ${generatedUiLimits.questions} questions, ${generatedUiLimits.depth} levels, ${generatedUiLimits.bytes / 1024} KB.
Ask only what you need, in plain words.`;
