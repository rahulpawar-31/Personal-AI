// Tracks which request is newest, so a late answer cannot replace a newer one.
// next() starts a request and returns a check that stays true until another
// request starts or cancel() is called.
export function latestOnly() {
  let latest = 0;
  return {
    next() {
      const id = ++latest;
      return () => id === latest;
    },
    cancel() {
      latest += 1;
    },
  };
}
