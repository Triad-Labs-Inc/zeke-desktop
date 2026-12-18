/**
 * The presenter window's channels, apart from every other preload's: a
 * sandboxed preload cannot share a module (see `electron.vite.config.ts`).
 * The types are in `slidesPresenterIpc.ts`.
 */
export const PresenterWindowChannel = {
  load: "slidesPresenter:presenter:load",
  step: "slidesPresenter:presenter:step",
  goTo: "slidesPresenter:presenter:goTo",
  swapScreens: "slidesPresenter:presenter:swapScreens",
  end: "slidesPresenter:presenter:end",
  // What the main process tells it: the index of the slide on screen.
  slideChanged: "slidesPresenter:presenter:slideChanged",
} as const;
