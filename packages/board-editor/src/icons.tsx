import type { WhiteboardShape } from "@zeke/shared/whiteboard";
import type { BoardTool } from "./tools.ts";

// Icons on a 24px grid, drawn in the text colour.
const Icon = ({
  path,
  size = 20,
  strokeWidth = 1.8,
}: {
  readonly path: string;
  readonly size?: number;
  readonly strokeWidth?: number;
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d={path} />
  </svg>
);

const toolPaths: Readonly<Record<BoardTool, string>> = {
  select: "M5 3l5.500 17 3-7 7-3z",
  sticky: "M4 4h16v10l-6 6H4zM14 20v-6h6",
  pen: "M4 20l1-5L16 4l4 4L9 19z",
  shape: "M4 4h11v11H4zM15 9.500a5.500 5.500 0 1 1-5.500 5.500",
  arrow: "M5 19L19 5M9 5h10v10",
  text: "M5 7V4h14v3M12 4v16M9 20h6",
  frame: "M7 3v18M17 3v18M3 7h18M3 17h18",
  comment: "M4 5h16v11H9l-5 4z",
};

export const ToolIcon = ({
  tool,
  size = 20,
}: {
  readonly tool: BoardTool;
  readonly size?: number;
}) => <Icon path={toolPaths[tool]} size={size} />;

const shapePaths: Readonly<Record<WhiteboardShape, string>> = {
  rect: "M4 6h16v12H4z",
  ellipse: "M3 12a9 7 0 1 0 18 0a9 7 0 1 0-18 0",
  diamond: "M12 3l9 9-9 9-9-9z",
};

export const ShapeIcon = ({ shape }: { readonly shape: WhiteboardShape }) => (
  <Icon path={shapePaths[shape]} />
);

export const PenWidthIcon = ({ width }: { readonly width: number }) => (
  <Icon path="M4 15c4-8 6-8 8-3s4 4 8-3" strokeWidth={width * 0.8} />
);

export const CommentIcon = () => <Icon size={17} path={toolPaths.comment} />;
export const OpenIcon = () => <Icon size={17} path="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6" />;
export const ChevronIcon = () => <Icon size={14} path="M6 9l6 6 6-6" />;
export const CheckIcon = () => <Icon size={15} path="M5 12.500l5 5L19 7.500" />;
export const PlusIcon = ({ size = 20 }: { readonly size?: number }) => (
  <Icon size={size} path="M12 5v14M5 12h14" />
);
/** An agent's face. */
export const AgentIcon = ({ size = 22 }: { readonly size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 22 22" aria-hidden="true">
    <circle cx="11" cy="11" r="11" fill="var(--board-text)" />
    <g fill="none" stroke="var(--board-surface)" strokeWidth="1.200">
      <circle cx="7.700" cy="10.500" r="2.500" />
      <circle cx="14.300" cy="10.500" r="2.500" />
      <path d="M10.200 10.500h1.600" />
    </g>
    <circle cx="7.700" cy="10.500" r="0.800" fill="var(--board-surface)" />
    <circle cx="14.300" cy="10.500" r="0.800" fill="var(--board-surface)" />
  </svg>
);
/** A page among lines: something of Zeke on the board. */
export const CardIcon = () => <Icon size={17} path="M4 5h16v14H4zM8 10h8M8 14h5" />;
export const PictureIcon = () => (
  <Icon size={18} path="M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.500 9h.01" />
);
export const SmallerIcon = () => <Icon size={17} path="M6 12h12" />;
export const LargerIcon = () => <Icon size={17} path="M12 6v12M6 12h12" />;
export const ToFrontIcon = () => <Icon size={17} path="M12 20V8M6 13l6-6 6 6M5 3.500h14" />;
export const ToBackIcon = () => <Icon size={17} path="M12 4v12M6 11l6 6 6-6M5 20.500h14" />;
export const DeleteIcon = () => <Icon size={17} path="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />;
export const DuplicateIcon = () => <Icon size={20} path="M8 8h12v12H8zM16 8V4H4v12h4" />;
export const UndoIcon = () => <Icon path="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />;
export const RedoIcon = () => <Icon path="M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3" />;
export const NewPinIcon = () => <Icon size={12} strokeWidth={2.6} path="M12 5v14M5 12h14" />;
export const ResolvedPinIcon = () => (
  <Icon size={13} strokeWidth={2.4} path="M5 12.500l5 5L19 7.500" />
);
export const CloseIcon = () => <Icon size={14} path="M6 6l12 12M18 6L6 18" />;
