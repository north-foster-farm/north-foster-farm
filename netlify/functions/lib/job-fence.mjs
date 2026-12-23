// The fence on a run's work outside its own record (docs/resumable-jobs.md,
// "The base", property 38), for a job built with `fence: true`. A run that
// lost its claim and wakes later already fails its next write to its own
// record. What it writes elsewhere, and what it asks of an outside
// service, it does only while its record has no end mark and its claim
// is its own:
// - A write reads the record and its etag, then the job's own record
//   (the fence), then swaps on the etag of the first read, so a takeover's
//   write, which lands after the fence read, makes the stale swap land
//   nothing. A `set` is that swap, or a `create` where the read found
//   nothing. A swap that loses tries again, up to SWAPS times, then fails
//   the step, and never falls back to a plain `set`.
// - A customer record, a ledger and a member code's index are never
//   deleted: a job ends each by a swap to a tombstone (lib/address-key.mjs
//   isTombstone), and the fenced `delete` throws on them.
// - An outside call is made only after the fence.

import { HASHED } from "./address-key.mjs";
import { ClaimLost } from "./job-words.mjs";

// How many times a fenced write reads, fences and swaps before it fails.
export const SWAPS = 5;

// -> a check that throws ClaimLost once the run's claim is no longer
// its own. Each claim's `run` is new, and only the run that holds it
// moves its `n` on (renewing, or marking a step), so a `run` still the
// run's own is its claim at its latest `n`.
export const fenceOf = (held) => async () => {
  const { name, key, claim } = held.record;
  const now = await held.stores.jobs.get(`job/${name}/${key}`);

  if (!now || now.end || now.claim?.run !== claim?.run
    || now.claim?.n < claim?.n) {
    throw new ClaimLost();
  }
};

// The keys another writer can make again, which no job deletes: a
// customer record and a ledger under their hashed key, and a member
// code's index under any code.
const kept = (key) => {
  const [kind, rest] = [key.slice(0, key.indexOf("/")),
    key.slice(key.indexOf("/") + 1)];

  return kind === "member-id"
    || (["customer", "credit", "cart"].includes(kind)
      && HASHED.test(rest));
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The write that kept losing its swap: the step fails, a try.
const lostSwaps = () => new Error("Another writer kept changing a record " +
  `this job writes, ${SWAPS} times. Nothing changed. Try again in a ` +
  "minute.");

// A store whose writes each pass the fence first.
const fencedStore = (store, fence) => ({
  ...store,
  set: async (key, value) => {
    for (let i = 0; i < SWAPS; i++) {
      const found = await store.getTagged(key);

      // A swap whose answer said lost may have landed after all.
      if (i > 0 && found && same(found.value, value)) return;
      await fence();
      if (found ? await store.swap(key, value, found.etag)
        : await store.create(key, value)) return;
    }
    throw lostSwaps();
  },
  // A caller's own read came before this: its etag, or the nothing a
  // `create` expects, is read before the fence.
  create: async (key, value) => {
    await fence();

    return store.create(key, value);
  },
  swap: async (key, value, etag) => {
    await fence();

    return store.swap(key, value, etag);
  },
  delete: async (key) => {
    if (kept(key)) {
      throw new TypeError("A job never deletes a customer record, a " +
        "ledger or a member code's index: it ends one by a swap to a " +
        "tombstone.");
    }
    await fence();

    return store.delete(key);
  },
});

// Every store but the jobs' fenced. The jobs store holds the job's own
// record and its party locks, which the base and lib/move-party.mjs
// guard themselves.
export const fencedStores = (stores, fence) => Object.fromEntries(
  Object.entries(stores).map(([name, store]) => [name,
    name !== "jobs" && typeof store?.getTagged === "function"
      && typeof store?.set === "function" ? fencedStore(store, fence)
      : store]));

// An outside call made only after the fence.
const fencedCall = (call, fence) => async (...args) => {
  await fence();

  return call(...args);
};

// The run's drivers with their fetch fenced, a default fetch included.
export const fencedDrivers = (drivers = {}, fence) => ({
  ...drivers,
  fetchImpl: fencedCall(drivers.fetchImpl
    ?? ((...args) => globalThis.fetch(...args)), fence),
});

export const fencedMail = (mail, fence) => (typeof mail === "function"
  ? fencedCall(mail, fence) : mail);
