/**
 * The audience window's channels, apart from every other preload's: a
 * sandboxed preload cannot share a module (see `electron.vite.config.ts`).
 * The types are in `slidesPresenterIpc.ts`.
 */
export const AudienceWindowChannel = {
  load: "slidesPresenter:audience:load",
  step: "slidesPresenter:audience:step",
  jump: "slidesPresenter:audience:jump",
  end: "slidesPresenter:audience:end",
  // What the main process tells it: the slide on screen, without its notes.
  slideChanged: "slidesPresenter:audience:slideChanged",
} as const;
