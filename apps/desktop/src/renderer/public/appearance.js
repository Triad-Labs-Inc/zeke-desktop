// Sets the dark class and the chosen font before the first paint, so a window
// never flashes the wrong one. A classic script in <head> runs before the
// stylesheet paints; the module script loads later. lib/systemAppearance.ts
// keeps the class in sync with the system afterwards, and lib/chosenFont.ts
// the font with the choice.
document.documentElement.classList.toggle(
  "dark",
  window.matchMedia("(prefers-color-scheme: dark)").matches,
);

// Not named `zeke`: the preload has that name, and taking it again would stop
// this whole file from running.
/** @type {unknown} */
const preloaded = Reflect.get(window, "zeke");
if (preloaded instanceof Object && "font" in preloaded && typeof preloaded.font === "string") {
  document.documentElement.dataset.font = preloaded.font;
}
