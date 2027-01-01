// Criteria tests for lib/job-base.mjs (docs/resumable-jobs.md, "The
// base", properties 37 and 38), on the toy job: a job that gives
// `undroppable` words is never dropped, a drop ends the record by swap
// before its last read of the store, refusing when a read fails, and
// (round 6) a fenced job's writes read, fence, then swap, its store
// never deletes what another writer can make again, and a job without
// `fence: true` is not fenced.
//
// Written from the document by an agent that does not build it. Seams
// beyond the document's words and test/job-toy.mjs:
// - `undroppable(record, stores)` is the job's read of the store, as
//   lib/merge-job.mjs gives it today. "Its last read" is the base's
//   last call of it in a drop.
// - A read that fails is `undroppable` throwing.
// - A toy record not live is one whose `charge` threw: the base keeps
//   it, its claim let go.

import assert from "node:assert/strict";
import { test } from "node:test";

import { readStall, snapshot } from "./job-kit.mjs";
import {
  KEY, LEASE, ONE, PAT, PATH, SAM, SECOND, at, commandOf, inputOf, keyOf,
  recordOf, run, toyJob, world,
} from "./job-toy.mjs";

// Loaded in each test, so each fails on its own while it is missing.
const fence = () => import("../netlify/functions/lib/job-fence.mjs");

// A toy record stopped at `charge`, its claim let go. -> the world
const stopped = async (job) => {
  const w = await world();

  w.hooks["before:charge"] = () => {
    throw new Error("the wallet is down");
  };
  await run(w, job).catch(() => null);
  w.hooks["before:charge"] = null;
  assert.ok(recordOf(w) && !recordOf(w).end, "set up: kept, not ended");

  return w;
};

const WORDS = "This toy job has started, and dropping it would leave it half"
  + " done. Nothing changed.";

test("37. A job that gives `undroppable` words is not dropped: `jobs drop`"
  + " prints them and writes nothing", ONE, async () => {
  const job = await toyJob({ undroppable: async () => WORDS });
  const w = await stopped(job);
  const before = snapshot(w.stores);
  const lines = [];

  await commandOf(w, [job], { out: (line) => lines.push(String(line)) })(
    "drop", ["toy", KEY]).catch(() => null);
  assert.ok(lines.includes(WORDS), `the words printed (${lines})`);
  assert.equal(snapshot(w.stores), before, "nothing written");
});

test("38. A drop ends the record by swap before its last read of the"
  + " store", ONE, async () => {
  const seen = [];
  const job = await toyJob({ undroppable: async (_record, stores) => {
    seen.push(Boolean((await stores.jobs.get(PATH))?.end));

    return null;
  } });
  const w = await stopped(job);

  await commandOf(w, [job])("drop", ["toy", KEY]);
  assert.ok(recordOf(w)?.end, "dropped");
  assert.equal(seen.at(-1), true,
    `the last read saw the record ended (${seen})`);
});

test("38. A drop whose read of the store fails is refused with nothing"
  + " written", ONE, async () => {
  const job = await toyJob({ undroppable: async () => {
    throw new Error("the store is unreachable");
  } });
  const w = await stopped(job);
  const before = snapshot(w.stores);

  await commandOf(w, [job])("drop", ["toy", KEY]).catch(() => null);
  assert.equal(recordOf(w)?.end ?? null, null, "not dropped");
  assert.equal(snapshot(w.stores), before, "nothing written");
});

// --- Round 6: the fence's order (property 38) --------------------------

const SAM_AT = at(LEASE.request + 2 * SECOND);
const TAKEOVER_AT = at(LEASE.request + SECOND);

// The toy job's outside records: every customers key but the inputs.
const outsideOf = (w) => JSON.stringify([...w.stores.customers.data]
  .filter(([key]) => !/^toy\/[A-Za-z0-9_-]{43}$/.test(key)).sort());

// While the first run is held: its lease runs out, another run takes
// the job over and finishes it, and SAM's run charges the wallet.
const tookOverThenSam = async (w, job) => {
  await run(w, job, { now: TAKEOVER_AT });
  await run(w, job, { now: SAM_AT, input: inputOf(SAM) });
};

// The toy world for PAT and SAM after PAT's run is held just after the
// read `pick` picks while `tookOverThenSam` runs, then wakes or is gone
// there. -> the world
const heldToy = async (job, pick, { wake }) => {
  const w = await world([PAT, SAM]);
  const c = readStall(w.stores, pick);
  const ran = run(w, job, { stores: c.stores }).catch(() => null);

  await c.reached();
  await tookOverThenSam(w, job);
  if (wake) c.wake();
  else c.kill();
  await ran;

  return w;
};

// A read of the toy record while it runs, begun and not ended.
const runRead = (method, key, found) => {
  const record = method === "getTagged" ? found?.value : found;

  return key === PATH && Boolean(record?.state) && !record.end;
};
const nthRunRead = (n) => {
  let seen = 0;

  return (name, method, key, found) => name === "jobs"
    && runRead(method, key, found) && (seen += 1) === n;
};

// How many such reads an uncut fenced toy run makes.
const runReads = async (job) => {
  const w = await world([PAT, SAM]);
  let seen = 0;
  const counted = (method) => async (key, ...rest) => {
    const found = await w.stores.jobs[method](key, ...rest);

    if (runRead(method, key, found)) seen += 1;

    return found;
  };

  await run(w, job, { stores: { ...w.stores, jobs: { ...w.stores.jobs,
    get: counted("get"), getTagged: counted("getTagged") } } });

  return seen;
};

// The step's own read of the wallet, before its write.
const walletRead = (name, method, key) => name === "customers"
  && method === "get" && key === "toy/wallet";

test("38. In a job built with `fence: true`, a run held just after each"
  + " read of its record, the fence's among them, while another run took"
  + " the job over and a second job charged the wallet, writes nothing"
  + " when it wakes", ONE, async (t) => {
  const job = await toyJob({ fence: true });
  const reads = await runReads(job);

  assert.ok(reads > 0, "set up: the run reads its record");
  for (let n = 1; n <= reads; n += 1) {
    await t.test(`held after read ${n}`, async () => {
      const without = outsideOf(await heldToy(job, nthRunRead(n),
        { wake: false }));
      const woken = outsideOf(await heldToy(job, nthRunRead(n),
        { wake: true }));

      assert.equal(woken, without, "the world without the stale run");
    });
  }
});

test("38. In a job built with `fence: true`, a run held between its own"
  + " read of the wallet and its write lands nothing when it wakes", ONE,
async () => {
  const job = await toyJob({ fence: true });
  const without = outsideOf(await heldToy(job, walletRead, { wake: false }));
  const woken = outsideOf(await heldToy(job, walletRead, { wake: true }));

  assert.equal(woken, without, "the world without the stale run");
});

test("38. A job built without `fence: true` is not fenced: a run held"
  + " between its read of the wallet and its write lands that write when"
  + " it wakes, as it did before the fence", ONE, async () => {
  const job = await toyJob();
  const w = await heldToy(job, walletRead, { wake: true });

  const wallet = w.stores.customers.data.get("toy/wallet");

  assert.deepEqual(wallet, { balance: 1_500, lines: [keyOf(PAT)] },
    "the held run's write, over SAM's charge");
});

// --- Round 6: the fenced store (property 38) ---------------------------

const passing = async () => {};
const HASH = keyOf(PAT);
// The kinds another writer can make again, which a job ends by a
// tombstone and never deletes: [store, key].
const KEPT = [
  ["customers", `customer/${HASH}`],
  ["customers", `credit/${HASH}`],
  ["customers", `cart/${HASH}`],
  ["customers", "member-id/NFM-AAAA-BBBB"],
];
// The deletes that stay, each harmless when stale: [store, key].
const HARMLESS = [
  ["customers", `customer/${PAT}`],
  ["customers", `credit/${PAT}`],
  ["customers", `cart/${PAT}`],
  ["customers", `support/${HASH}/m1`],
  ["customers", "messages/m1"],
  ["auth", "session/s1"],
  ["auth", `change-rate/${PAT}`],
  ["auth", `rate/giftcard/${PAT}`],
  ["jobs", PATH],
];

test("38. The fenced store's `delete` throws on a customer record, a"
  + " ledger, a cart and a member code's index, and deletes nothing", ONE,
async (t) => {
  const { fencedStores } = await fence();

  for (const [name, key] of KEPT) {
    await t.test(`${name} ${key}`, async () => {
      const w = await world();

      await w.stores[name].set(key, { kept: true });
      await assert.rejects(fencedStores(w.stores, passing)[name]
        .delete(key));
      assert.deepEqual(w.stores[name].data.get(key), { kept: true });
    });
  }
});

test("38. The fenced store deletes the harmless kinds: old key forms, a"
  + " key named by its own id, a sign-in, a rate key under the address and"
  + " the jobs store's records", ONE, async (t) => {
  const { fencedStores } = await fence();

  for (const [name, key] of HARMLESS) {
    await t.test(`${name} ${key}`, async () => {
      const w = await world();

      await w.stores[name].set(key, { kept: false });
      await fencedStores(w.stores, passing)[name].delete(key);
      assert.equal(w.stores[name].data.get(key), undefined);
    });
  }
});

// The customers store with every swap losing, as when another writer
// lands first each time; with `landing`, each lost swap's value lands
// anyway, as a swap whose answer was lost. Its calls kept in `calls`.
const losing = (store, { landing = false } = {}) => {
  const calls = [];

  return { calls, store: { ...store,
    swap: async (key, value, ...rest) => {
      calls.push("swap");
      if (landing) await store.swap(key, value, ...rest);

      return false;
    },
    set: async (...args) => {
      calls.push("set");

      return store.set(...args);
    } } };
};

test("38. A fenced write whose swap keeps losing tries again, then fails,"
  + " and never falls back to a `set`", ONE, async () => {
  const { fencedStores } = await fence();
  const w = await world();
  const lost = losing(w.stores.customers);

  await w.stores.customers.set("toy/wallet", { balance: 1 });
  await assert.rejects(fencedStores({ ...w.stores, customers: lost.store },
    passing).customers.set("toy/wallet", { balance: 2 }));
  assert.ok(lost.calls.filter((call) => call === "swap").length > 1,
    `tried again (${lost.calls})`);
  assert.equal(lost.calls.includes("set"), false, "no `set`");
  assert.deepEqual(w.stores.customers.data.get("toy/wallet"), { balance: 1 },
    "nothing written");
});

test("38. A fenced write whose swap lost but whose re-read finds the value"
  + " it meant to write is done", ONE, async () => {
  const { fencedStores } = await fence();
  const w = await world();
  const lost = losing(w.stores.customers, { landing: true });

  await w.stores.customers.set("toy/wallet", { balance: 1 });
  await fencedStores({ ...w.stores, customers: lost.store }, passing)
    .customers.set("toy/wallet", { balance: 2 });
  assert.deepEqual(w.stores.customers.data.get("toy/wallet"), { balance: 2 });
  assert.equal(lost.calls.includes("set"), false, "no `set`");
});
