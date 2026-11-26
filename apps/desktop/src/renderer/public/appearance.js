// Sets the dark class before the first paint, so a dark window never flashes
// light. A classic script in <head> runs before the stylesheet paints; the
// module script loads later. lib/systemAppearance.ts keeps the class in sync
// with the system afterwards.
document.documentElement.classList.toggle(
  "dark",
  window.matchMedia("(prefers-color-scheme: dark)").matches,
);
