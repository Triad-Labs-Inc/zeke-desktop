/**
 * Marks <html> with the window's title bar, for the CSS in `styles.css`:
 * `data-title-bar="inset"` when macOS draws the traffic lights over the
 * page, and `data-full-screen` while the window is full screen, where
 * macOS hides them. Attributes, not props, so no component needs to know:
 * the strip and the drag regions are CSS keyed on them.
 *
 * With a native title bar it sets nothing and follows nothing.
 *
 * Returns a function that stops following.
 */
export function followTitleBar(): () => void {
  const zeke = window.zeke;
  if (zeke.titleBar !== "inset") {
    return () => {};
  }
  const html = document.documentElement;
  html.dataset["titleBar"] = "inset";

  let stopped = false;
  // A change told after the question was asked is newer than its answer.
  let heardChange = false;
  const apply = (fullScreen: boolean) => {
    html.toggleAttribute("data-full-screen", fullScreen);
  };

  const stopListening = zeke.onFullScreenChanged((fullScreen) => {
    heardChange = true;
    apply(fullScreen);
  });
  zeke.isFullScreen().then(
    (fullScreen) => {
      if (!stopped && !heardChange) {
        apply(fullScreen);
      }
    },
    // Unanswered, the window counts as not full screen: the strip stays.
    () => {},
  );

  return () => {
    stopped = true;
    stopListening();
  };
}
