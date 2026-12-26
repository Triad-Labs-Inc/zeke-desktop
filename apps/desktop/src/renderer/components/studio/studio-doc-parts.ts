/** How a doc's title looks above its body in Studio. */
export const studioDocTitleClass =
  "w-full font-display text-display font-bold tracking-[-0.01em] text-foreground wrap-anywhere";

export const openStudioDocLink = (href: string) => {
  window.zeke
    .openMessageLink(href)
    .catch((error: unknown) => console.error("Could not open a link", error));
};
