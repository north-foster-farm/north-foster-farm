// One record changed by compare-and-swap, for the passes (#301) and the
// gift cards (#1029): two function instances can never both take one.

const SWAPS = 5;

// Reads `key` from `store`, lets `change` decide from what is stored
// now, and writes only if no one wrote in between. `change` -> the next
// record, or null to write nothing; it may throw to refuse. `what`
// names the record in the error when it keeps changing. -> what was
// written, or null.
export const swapRecord = async (store, key, change, what) => {
  for (let i = 0; i < SWAPS; i++) {
    const found = await store.getTagged(key);
    const next = found ? change(found.value) : null;

    if (!next) return null;
    if (await store.swap(key, next, found.etag)) return next;
  }

  throw new Error(`${what} kept changing. Try again.`);
};
