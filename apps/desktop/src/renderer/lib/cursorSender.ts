/**
 * Sends the window's place through `send`, at most once every `waitMs`: a
 * burst (typing, a drag) sends its first and its last place, and a place
 * `same` as the last one sent is not sent again. `null` (no place) is a
 * place too.
 */
export function makeCursorSender<T>(
  send: (place: T | null) => void,
  same: (a: T, b: T) => boolean,
  waitMs: number,
) {
  let last: { readonly place: T | null } | undefined;
  let lastAt = Number.NEGATIVE_INFINITY;
  let waiting: { readonly place: T | null } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const samePlace = (a: T | null, b: T | null) =>
    a === b || (a !== null && b !== null && same(a, b));
  const flush = () => {
    timer = undefined;
    if (waiting === undefined) {
      return;
    }
    const { place } = waiting;
    waiting = undefined;
    if (last !== undefined && samePlace(last.place, place)) {
      return;
    }
    last = { place };
    lastAt = Date.now();
    send(place);
  };
  return {
    place: (place: T | null) => {
      if (disposed) {
        return;
      }
      waiting = { place };
      if (timer !== undefined) {
        return;
      }
      const wait = lastAt + waitMs - Date.now();
      if (wait <= 0) {
        flush();
      } else {
        timer = setTimeout(flush, wait);
      }
    },
    /** Sends what is waiting now, then nothing more. */
    dispose: () => {
      clearTimeout(timer);
      flush();
      disposed = true;
    },
  };
}
