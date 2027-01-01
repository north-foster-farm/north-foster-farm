// The kit for testing a job on lib/job-base.mjs (docs/resumable-jobs.md,
// "Testing"): a store that fails where a test says, and `everyCut`,
// which cuts a job at each of its writes in turn and runs it again.
// test/job-base.test.mjs tests the base with it, and each job's own
// test is its setup and its check.

import assert from "node:assert/strict";

// Loaded when first used, so a test file that imports the kit loads
// before the base exists.
const base = () => import("../netlify/functions/lib/job-base.mjs");

const WRITES = ["set", "create", "swap", "delete"];

// A cut: the store failed, or its answer was lost.
class Cut extends Error {}

// `store` with its writes failing where `when(method, key, n)` says,
// `n` counting this store's writes from 1: "throw" fails the write
// with nothing stored, "lose" stores the value and then throws, as a
// lost answer does. Anything else lets the write through. Reads are
// the store's own.
export const faultyStore = (store, when) => {
  let n = 0;
  const write = (method) => async (key, ...rest) => {
    n += 1;

    const fault = when(method, key, n);

    if (fault === "throw") throw new Cut(`${method} ${key}: refused`);

    const answer = await store[method](key, ...rest);

    if (fault === "lose") throw new Cut(`${method} ${key}: answer lost`);

    return answer;
  };

  return {
    ...store,
    ...Object.fromEntries(WRITES.map((method) => [method, write(method)])),
  };
};

// `store` with `act()` awaited once, just before the first write that
// `when(method, key, n)` picks, and that write then made as asked:
// another run's write landing between this run's read and its own.
export const interleaved = (store, when, act) => {
  let n = 0;
  let acted = false;
  const write = (method) => async (key, ...rest) => {
    n += 1;
    if (!acted && when(method, key, n)) {
      acted = true;
      await act();
    }

    return store[method](key, ...rest);
  };

  return {
    ...store,
    ...Object.fromEntries(WRITES.map((method) => [method, write(method)])),
  };
};

// `store` with each write it is asked for kept in `writes`, in order,
// as { method, key, value }, and then made.
export const watched = (store) => {
  const writes = [];
  const write = (method) => async (key, value, ...rest) => {
    writes.push({ method, key, value: structuredClone(value) });

    return store[method](key, value, ...rest);
  };

  return {
    ...store, writes,
    ...Object.fromEntries(WRITES.map((method) => [method, write(method)])),
  };
};

// A set of stores (testStores()), each made faulty by one `when`,
// whose `n` counts the writes to every store of the set together.
const faultyStores = (stores, when) => {
  let n = 0;
  const counted = (method, key) => {
    n += 1;

    return when(method, key, n);
  };

  return Object.fromEntries(Object.entries(stores).map(([name, store]) => [
    name,
    store && typeof store.get === "function"
      ? faultyStore(store, counted) : store,
  ]));
};

// A `mail` option that keeps what it was given.
export const mailbox = () => {
  const sent = [];

  return {
    sent,
    mail: async (message) => {
      sent.push(message);

      return { id: `m${sent.length}`, driver: "test" };
    },
  };
};

// Every record of every store, for "nothing was written".
export const snapshot = (stores) => JSON.stringify(Object.entries(stores)
  .filter(([, store]) => store && store.data instanceof Map)
  .map(([name, store]) => [name, [...store.data].sort()]));

const LATER = 3 * 60_000;

// A run's options moved on to `time`: its `clock` and its `now`, each
// given as a time or as a function that reads one, in the same form.
const timeOf = (now) => (typeof now === "function" ? now() : now);
const like = (now, time) => (typeof now === "function" ? () => time : time);
const laterOf = (options, time) => ({
  ...options, now: like(options.now, time),
  ...(options.clock ? { clock: like(options.clock, time) } : {}),
});
const ENDED = ["done", "ended", "refused"];

// The job run once unbroken, then once per write it made and per kind
// of fault, cut at that write and run again until it ends, as the
// caller's retry or the jobs run would, each run later than any lease.
// `setup()` -> a fresh world { stores, input, options } (and whatever
// the job's fakes need), `options` as runJob takes them, with a
// `clock` or a `now`.
// `check(world, { cut, mode, first, ended })` asserts the end state;
// `cut` is null for the unbroken run.
export const everyCut = async (job, setup, check, {
  modes = ["throw", "lose"], tries = 4,
} = {}) => {
  const { runJob } = await base();
  const clean = await setup();
  let writes = 0;
  const counted = faultyStores(clean.stores, () => {
    writes += 1;

    return null;
  });
  const whole = await runJob(counted, job, clean.input, clean.options);

  assert.equal(whole.status, "done", "an unbroken run ends done");
  assert.ok(writes > 0, "the job writes");
  await check(clean, { cut: null, mode: null, first: whole, ended: whole });

  for (let cut = 1; cut <= writes; cut += 1) {
    for (const mode of modes) {
      const world = await setup();
      const faulty = faultyStores(world.stores, (method, key, n) =>
        (n === cut ? mode : null));
      const first = await runJob(faulty, job, world.input, world.options)
        .catch((error) => ({ status: "crashed", error }));
      let ended = first;
      let at = timeOf(world.options.clock || world.options.now);

      for (let i = 0; i < tries && !ENDED.includes(ended.status); i += 1) {
        at = new Date(at.getTime() + LATER);
        ended = await runJob(world.stores, job, world.input,
          laterOf(world.options, at));
      }
      await check(world, { cut, mode, first, ended });
    }
  }

  return writes;
};

// `everyCut` for a run that is not one `runJob` call: a request
// through its handler, a sweep. `act(world, stores)` runs it once on
// the stores given; it is run unbroken on a fresh world, its writes to
// every store of the world counted, then once per write and per kind
// of fault on another fresh world, cut there. `check(world, { cut,
// mode, first })` then settles the world (a retry, a sweep) and
// asserts its end state; `first` is what `act` gave, or `{ crashed }`
// with the error it threw, and `cut` is null for the unbroken run.
// -> the writes counted.
export const everyWriteCut = async (setup, act, check, {
  modes = ["throw", "lose"],
} = {}) => {
  const clean = await setup();
  let writes = 0;
  const counted = faultyStores(clean.stores, () => {
    writes += 1;

    return null;
  });
  const whole = await act(clean, counted);

  assert.ok(writes > 0, "the run writes");
  await check(clean, { cut: null, mode: null, first: whole });

  for (let cut = 1; cut <= writes; cut += 1) {
    for (const mode of modes) {
      const world = await setup();
      const faulty = faultyStores(world.stores, (method, key, n) =>
        (n === cut ? mode : null));
      const first = await act(world, faulty)
        .catch((error) => ({ crashed: error }));

      await check(world, { cut, mode, first });
    }
  }

  return writes;
};

const READS = ["get", "getTagged"];

// A run held just after a read of its store returns: the first read
// that `pick(name, method, key, value)` picks, `name` the store's and
// `value` what the read found. The run waits
// there, its read in hand, until `wake()`, and after `kill()` every
// write it makes refuses, as a run gone does. A fence's read of the
// job's record is such a read, so this cuts between a fence and the
// write after it (docs/resumable-jobs.md, base property 38).
// -> the controller, its `stores` the held run's
export const readStall = (stores, pick) => {
  const c = { gone: false, armed: true, waiting: null, onWait: null };
  const wait = () => new Promise((go) => {
    c.waiting = go;
    c.onWait?.();
  });
  const read = (name, store, method) => async (key, ...rest) => {
    const value = await store[method](key, ...rest);

    if (c.armed && pick(name, method, key, value)) {
      c.armed = false;
      await wait();
    }

    return value;
  };
  const write = (store, method) => async (key, ...rest) => {
    if (c.gone) throw new Error(`${method} ${key}: the run is gone`);

    return store[method](key, ...rest);
  };
  const wrap = (name, store) => ({ ...store,
    ...Object.fromEntries(READS.map((method) => [method,
      read(name, store, method)])),
    ...Object.fromEntries(WRITES.map((method) => [method,
      write(store, method)])) });

  c.stores = Object.fromEntries(Object.entries(stores).map(([name, s]) =>
    [name, typeof s?.get === "function" ? wrap(name, s) : s]));
  c.reached = () => new Promise((done) => {
    if (c.waiting) done();
    else c.onWait = done;
  });
  c.wake = () => {
    const go = c.waiting;

    c.waiting = null;
    c.onWait = null;
    go?.();
  };
  c.kill = () => {
    c.gone = true;
    c.wake();
  };

  return c;
};
