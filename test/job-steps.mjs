// Faults picked by a job's step, on the harness of test/job-kit.mjs
// (docs/resumable-jobs.md, "Testing"): the write to a job's record that
// marks a step done, cut there or raced by another run, the steps a run
// marked done, a real clock held still for runs that share it, and the
// same faults at the nth write across all of a run's stores.

import { faultyStore, interleaved } from "./job-kit.mjs";

// Each store of `stores` that holds records, wrapped by `wrap(store)`.
export const eachStore = (stores, wrap) => Object.fromEntries(
  Object.entries(stores).map(([name, store]) => [name,
    store && store.data instanceof Map ? wrap(store) : store]));

// `stores` counting their writes, all together, in `count.n`.
// -> { stores, count }
export const counted = (stores) => {
  const count = { n: 0 };

  return {
    count,
    stores: eachStore(stores, (store) => faultyStore(store, () => {
      count.n += 1;

      return null;
    })),
  };
};

const READS = ["get", "getTagged", "list"];
const WRITES = ["set", "create", "swap", "delete"];

// `stores` with every read and every write outside the jobs store
// counted in `count.reads` and `count.writes`, and every swap that
// answers false in `count.lost`.
export const tallied = (stores, count) => eachStore(stores, (store) => ({
  ...store,
  ...Object.fromEntries(READS.map((method) => [method, (...args) => {
    count.reads += 1;

    return store[method](...args);
  }])),
  ...Object.fromEntries(WRITES.map((method) => [method, async (...args) => {
    if (store !== stores.jobs) count.writes += 1;

    const answer = await store[method](...args);

    if (method === "swap" && answer === false) count.lost += 1;

    return answer;
  }])),
}));

// `stores` with the `n`th write across all of them cut by `mode`
// ("throw" or "lose"), once.
export const cutWrite = (stores, n, mode) => {
  let seen = 0;

  return eachStore(stores, (store) => faultyStore(store, () => {
    seen += 1;

    return seen === n ? mode : null;
  }));
};

// `stores` with `act()` awaited just before the `n`th write across all
// of them, and that write then made: another run landing there.
export const beforeWrite = (stores, n, act) => {
  let seen = 0;

  return eachStore(stores, (store) => interleaved(store, () => {
    seen += 1;

    return seen === n;
  }, act));
};

// Whether a write to the record at `path` marks `step` done.
const marks = (path, step) => (method, key, value) => key === path
  && Boolean(value && value.steps && value.steps[step]
    && value.steps[step].doneAt);

// `store` made by `wrap(store, when)` with `when(method, key)` seeing
// the value written too, as `pick(method, key, value)`.
export const byValue = (store, wrap, pick) => {
  let value;
  const inner = wrap(store, (method, key) => pick(method, key, value));

  return {
    ...inner,
    ...Object.fromEntries(["set", "create", "swap", "delete"].map((m) => [
      m, (key, next, ...rest) => {
        value = next;

        return inner[m](key, next, ...rest);
      }])),
  };
};

// `stores` with the first write that marks `step` done on the record
// at `path` cut by `mode` ("throw" or "lose"), once.
export const cutAt = (stores, path, step, mode) => {
  let cut = false;

  return {
    ...stores,
    jobs: byValue(stores.jobs, (store, when) => faultyStore(store,
      (method, key) => {
        if (cut || !when(method, key)) return null;
        cut = true;

        return mode;
      }), marks(path, step)),
  };
};

// `stores` with `act()` awaited just before the first write that marks
// `step` done on the record at `path`, and that write then made:
// another run taking over meanwhile.
export const takenOverAt = (stores, path, step, act) => ({
  ...stores,
  jobs: byValue(stores.jobs, (store, when) => interleaved(store, when, act),
    marks(path, step)),
});

// The steps the record at `path` was marked done with, in order, read
// off a watched jobs store's writes.
export const stepsDone = (writes, path) => {
  const seen = [];

  for (const { key, value } of writes) {
    if (key !== path || !value || !value.steps) continue;
    for (const [name, step] of Object.entries(value.steps)) {
      if (step && step.doneAt && !seen.includes(name)) seen.push(name);
    }
  }

  return seen;
};

// The real clock held at `start`, and moved only when told, so a lease
// and a business time agree: one per test. With no test, the clock is
// left alone. -> move(when)
const CLOCKS = new WeakMap();

export const heldClock = (t, start) => {
  if (!t) return () => {};
  if (!CLOCKS.has(t)) {
    t.mock.timers.enable({ apis: ["Date"], now: start.getTime() });
    CLOCKS.set(t, (next) => t.mock.timers.setTime(next.getTime()));
  }

  return CLOCKS.get(t);
};
