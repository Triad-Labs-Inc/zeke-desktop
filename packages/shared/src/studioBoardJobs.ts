/**
 * What a person can ask an agent to do with a private whiteboard without
 * typing it: the names and hints the box shows, and what the agent is told.
 * Each uses only what every agent in Studio has already. Pure and Effect-free.
 */

export const studioBoardJobIds = [
  "sort",
  "evidence",
  "challenge",
  "draw",
  "prototype",
  "slides",
  "sheet",
  "page",
] as const;
export type StudioBoardJobId = (typeof studioBoardJobIds)[number];

export interface StudioBoardJob {
  readonly id: StudioBoardJobId;
  readonly name: string;
  readonly hint: string;
}

export const studioBoardJobs: ReadonlyArray<StudioBoardJob> = [
  { id: "sort", name: "Sort by theme", hint: "Group what belongs together" },
  { id: "evidence", name: "Find the evidence", hint: "Add quotes and numbers with their source" },
  { id: "challenge", name: "Challenge it", hint: "Point out what’s missing or doubtful" },
  { id: "draw", name: "Draw it", hint: "Make a flow or diagram from this" },
  { id: "prototype", name: "Build a prototype", hint: "Make a clickable screen from this" },
];

/** What "Turn it into…" offers: each makes a new private file and leaves the board alone. */
export const studioBoardTurnInto: ReadonlyArray<StudioBoardJob> = [
  { id: "slides", name: "Slides", hint: "A new private deck" },
  { id: "sheet", name: "A sheet", hint: "A new private spreadsheet" },
  { id: "page", name: "A written page", hint: "A new Markdown file" },
];

/** Whether a job makes a new file and leaves the board as it is. */
export const makesStudioFile = (id: StudioBoardJobId): boolean =>
  studioBoardTurnInto.some((job) => job.id === id);

/** The job's name in the chat, where the person did not type any words. */
export const studioBoardJobWords: Readonly<Record<StudioBoardJobId, string>> = {
  sort: "Sort by theme",
  evidence: "Find the evidence",
  challenge: "Challenge it",
  draw: "Draw it",
  prototype: "Build a prototype",
  slides: "Turn it into slides",
  sheet: "Turn it into a sheet",
  page: "Turn it into a written page",
};

const leavesTheBoard =
  "Do not change the whiteboard. Keep to what it says: leave out what it does not answer, or mark it as open, and never fill a gap with something made up.";

export const studioBoardJobInstructions: Readonly<Record<StudioBoardJobId, string>> = {
  sort: [
    "Sort these by theme.",
    "Read every item first, then find the few groups they really fall into: three to six for most boards, fewer when there is little.",
    "Give each group a frame whose title says in a few words what its notes say together, and move the notes into it with put_in_frame.",
    "Only move what is there. Do not copy, reword, recolor or delete anything, and leave the arrows joined.",
    'Put what fits nowhere in a group called "On their own" rather than forcing it.',
    "Say in the chat what the groups are, in a line each.",
  ].join(" "),
  evidence: [
    "Find evidence for what these say, for each group (a frame), or for each item where there are no groups.",
    "Look only at this whiteboard, including what its cards keep, at the files this chat has, and at what the tools you already have in this chat can open.",
    "Add each quote or number as a sticky under or beside what it supports, word for word, with its source by name on the last line. When the source is a card on the board, join the two with an arrow.",
    "Never invent, round or guess a quote, a number or a source, and never give something you only remember as evidence.",
    "Where you find nothing, add nothing, and say so in the chat for each group. Say too when something speaks against a group.",
  ].join(" "),
  challenge: [
    "Challenge this.",
    "Look for what is missing, doubtful or taken for granted, and for whose view is not here.",
    "Add the points that matter most, five at most, each as one pink sticky beside what it is about, written as a question someone could go and answer.",
    "Do not edit, move, recolor or delete anything that is there.",
    "If it holds up, say so in the chat rather than looking for faults.",
  ].join(" "),
  draw: [
    "Draw this as a flow or a diagram, whichever shows it better.",
    "Use add_shape for the steps or things, with a few of their own words, and add_arrow from one to the other for how they lead on, all inside a new frame with a short title, in free space beside the items.",
    "Draw only what the items say or plainly imply. When the order or a link is a guess, say so in the chat.",
    "Leave the items themselves as they are.",
  ].join(" "),
  prototype: [
    "Build a prototype of the screen this describes.",
    "Write it as one HTML file in your working folder, with a plain name ending in .html, and all of its CSS and JavaScript inside. It must open without a network: no outside scripts, fonts or pictures.",
    "Its main controls must work when clicked and by keyboard, and it must fit a phone as well as a desktop. Take its words from the board, and mark invented data as sample data.",
    "A whiteboard cannot hold the page itself. So also add, in free space beside the items, a frame titled with the prototype's name that holds a simple drawing of its main screen, made of shapes and texts, and a text with the file's name that says it is in the chat.",
    "End by naming the file in the chat and saying what can be clicked.",
  ].join(" "),
  slides: [
    "Turn this into slides: make a new deck with studio_document_create.",
    "Tell what the items say in the order that makes the point best, one point to a slide, and name the source of a number or a quote where the board gives it.",
    leavesTheBoard,
  ].join(" "),
  sheet: [
    "Turn this into a sheet: make a new spreadsheet with studio_document_create.",
    "Give it one row for each thing and clear columns, such as its group, its words and what the board says about it, with numbers as numbers.",
    leavesTheBoard,
  ].join(" "),
  page: [
    "Turn this into a written page: write one Markdown file in your working folder, with a plain name ending in .md.",
    "Write it for someone who has not seen the board: a title, the point first, then what supports it under short headings, with the source of a number or a quote where the board gives it.",
    leavesTheBoard,
  ].join(" "),
};
