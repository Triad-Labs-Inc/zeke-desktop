import type { ReactNode } from "react";

// Inline icons, 16px on a 24px grid, drawn in the text colour.
const Icon = ({ children }: { readonly children: ReactNode }) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {children}
  </svg>
);

export const BoldIcon = () => (
  <Icon>
    <path d="M7 5h6a3.5 3.5 0 0 1 0 7H7z" />
    <path d="M7 12h7a3.5 3.5 0 0 1 0 7H7z" />
  </Icon>
);

export const ItalicIcon = () => (
  <Icon>
    <path d="M14 5h-4M14 19h-4M14 5l-4 14" />
  </Icon>
);

export const StrikeIcon = () => (
  <Icon>
    <path d="M5 12h14" />
    <path d="M16 7.5C15.4 6 13.9 5 12 5c-2.4 0-4 1.3-4 3 0 1.2.7 2.1 2 2.7" />
    <path d="M8 16.5c.6 1.5 2.1 2.5 4 2.5 2.4 0 4-1.3 4-3 0-.8-.3-1.5-.9-2" />
  </Icon>
);

export const CodeIcon = () => (
  <Icon>
    <path d="m9 8-4 4 4 4M15 8l4 4-4 4" />
  </Icon>
);

export const LinkIcon = () => (
  <Icon>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
  </Icon>
);

export const ChevronDownIcon = () => (
  <Icon>
    <path d="m7 10 5 5 5-5" />
  </Icon>
);

export const CheckIcon = () => (
  <Icon>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Icon>
);

export const CommentIcon = () => (
  <Icon>
    <path d="M21 12a8 8 0 0 1-11.8 7L4 20l1.2-4.6A8 8 0 1 1 21 12z" />
  </Icon>
);
