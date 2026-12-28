import type { FontChoice } from "@zeke/shared";

const apply = (font: FontChoice) => {
  document.documentElement.dataset["font"] = font;
};

/**
 * Keeps `data-font` on <html>, which `styles.css` reads the font from, in
 * step with the font chosen on this computer. `public/appearance.js` sets
 * the one the window opened with before the first paint.
 *
 * Returns a function that stops following.
 */
export function followChosenFont(): () => void {
  let active = true;
  let heard = false;
  const stop = window.zeke.onAppearanceChanged((view) => {
    heard = true;
    apply(view.font);
  });
  // A page that reloads starts with the font its window opened with. A view
  // heard while asking is newer than the answer.
  window.zeke.getAppearance().then(
    (view) => {
      if (active && !heard) apply(view.font);
    },
    (error: unknown) => console.error("Could not get the chosen font", error),
  );
  return () => {
    active = false;
    stop();
  };
}
