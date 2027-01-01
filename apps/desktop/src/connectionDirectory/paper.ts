import { awaitingCheck, type DirectoryApp } from "./directoryApp.ts";

export const paper: DirectoryApp = {
  appId: "paper",
  name: "Paper",
  maker: "Paper",
  url: "https://mcp.paper.design",
  state: awaitingCheck,
  source: { urls: ["https://paper.design/docs/mcp"], readOn: "2026-12-31" },
  category: "Plan and write",
  summary: "Read and draw designs",
  about:
    "Your agents can open and read the exact sizes, colors and words of a design, and draw new screens beside it.",
  thing: "A design",
  words: ["designs", "mockups", "screens", "layouts", "prototypes", "artboards"],
  topics: {
    read: "files, designs, styles, images and comments",
    delete: "layers, design tokens, files and folders",
  },
  tryAsking: [
    "“Build the settings screen from this design.”",
    "“Draw a dark version of this page.”",
  ],
  links: ["app.paper.design"],
};
