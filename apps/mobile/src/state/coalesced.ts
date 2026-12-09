/**
 * Runs `load` once at a time: a call while it runs asks for one more run
 * after it, so the last answer always reflects the last request.
 */
export const coalesced = (load: () => Promise<void>) => {
  let running: Promise<void> | null = null;
  let again = false;
  const run = async (): Promise<void> => {
    if (running !== null) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await load();
      } while (again);
    })();
    try {
      await running;
    } finally {
      running = null;
    }
  };
  return run;
};
