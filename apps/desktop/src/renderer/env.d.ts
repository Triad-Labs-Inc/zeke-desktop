import type { ZekeApi } from "../ipc.ts";
import type { AudienceWindowApi, PresenterWindowApi } from "../slidesPresenterIpc.ts";

declare global {
  interface Window {
    zeke: ZekeApi;
    /** Only in presenter view's presenter window (`present.html`). */
    zekePresenter?: PresenterWindowApi;
    /** Only in presenter view's audience window (`present.html`). */
    zekeAudience?: AudienceWindowApi;
  }
}
