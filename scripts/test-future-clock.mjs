/**
 * Node `--import` preload that shifts the wall clock (`Date.now()`, `new Date()`,
 * `Date()`) forward by 100 years while leaving explicit `new Date(arg)` and
 * `Date.parse(...)` untouched. Used by CI to catch any test that hardcodes a
 * "future" calendar date against the live clock instead of computing relative
 * dates or freezing time.
 */
const shiftMs = 100 * 365 * 24 * 60 * 60 * 1000;
const RealDate = globalThis.Date;

/** @param {ReadonlyArray<unknown>} args */
function FutureDate(...args) {
  if (!new.target) {
    return new RealDate(RealDate.now() + shiftMs).toString();
  }
  if (args.length === 0) {
    return new RealDate(RealDate.now() + shiftMs);
  }
  /** @type {unknown} */
  const constructed = Reflect.construct(RealDate, args, new.target);
  if (constructed instanceof RealDate) {
    return constructed;
  }
  return new RealDate(Number.NaN);
}

FutureDate.prototype = RealDate.prototype;
FutureDate.now = () => RealDate.now() + shiftMs;
FutureDate.parse = RealDate.parse.bind(RealDate);
FutureDate.UTC = RealDate.UTC.bind(RealDate);
Object.setPrototypeOf(FutureDate, RealDate);

Object.defineProperty(globalThis, "Date", {
  value: FutureDate,
  writable: true,
  configurable: true,
});
