// Criteria tests for the base's property 38 and the merge's criteria 35
// and 36 as the rename has them (docs/resumable-jobs.md, 2026-12-16):
// a run whose lease lapsed writes nothing once it wakes, and a mark
// whose job is over heals. Written from the document by an agent that
// does not build the job.
// - The stale run is the farm's rename of Pat from OLD to NEW, stalled
//   at a point inside a step: just before each write to a record the
//   job does not own (any store but the jobs store), and just after
//   each write to its own record that marks a step begun, before the
//   step's outside calls. Meanwhile, an hour on, its lease long
//   lapsed, the farm's `jobs resume` finishes the rename, or goes on
//   until it has marked the stalled step done and stops.
// - "The world without the stale run" is the stores as they stand
//   when the stale run wakes. Its outside calls are Resend's and
//   Square's (its drivers) and its mail.
// - A stale `record` create after the rename ended with no new record
//   is base property 37's case (a write whose job has ended, found by
//   its stale check), so it is left out here.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { getLedger } from "../netlify/functions/lib/credit.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { jobsCli } from "./job-cardsend-kit.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, NEW, OLD, asFarm, balances, jobsAt, keyOf, later,
  pathOf, recordOf, world,
} from "./job-rename-kit.mjs";

const WRITES = ["set", "create", "swap", "delete"];
const NEW_RECORD = `customer/${addressHash(NEW)}`;

// The steps a record has marked begun, by name.
const begun = (record) => new Set(Object.entries(record?.steps ?? {})
  .filter(([, mark]) => mark?.startedAt || mark?.doneAt)
  .map(([name]) => name));

// The step a record is in: the first one begun and not done, or the
// first not begun.
const stepIn = (record, order) => order.find((name) =>
  !record?.steps?.[name]?.doneAt) ?? null;

// `stores` with every write seen: `seen(i, name, method, key, value,
// write)`, where `write()` makes it. -> the stores
const watched = (stores, seen) => {
  const count = { i: 0 };

  return Object.fromEntries(Object.entries(stores).map(([name, store]) => [
    name, !(store?.data instanceof Map) ? store : {
      ...store,
      ...Object.fromEntries(WRITES.map((method) => [method,
        (key, value, ...rest) => {
          count.i += 1;

          return seen(count.i, name, method, key, value,
            () => store[method](key, value, ...rest));
        }])),
    }]));
};

// The drivers, each call counted in `calls`.
const drivers = (calls) => ({
  news: { moveContact: async () => {
    calls.push("resend");

    return "moved";
  } },
  square: { renameCustomerEmail: async () => {
    calls.push("square");

    return "renamed";
  } },
});

// The unbroken rename's stall points, and the order of its steps:
// "before" write n to a record the job does not own, and "after" write
// n to its own record that marks a step begun.
const stallPoints = async (t) => {
  const w = await world(t);
  const points = [];
  let last = null;
  const stores = watched(w.stores, async (i, name, method, key, value,
    write) => {
    if (name !== "jobs") {
      points.push({ at: i, when: "before", what: `${method} ${name} ${key}` });
    } else if (key === pathOf()) {
      const fresh = [...begun(value)].filter((s) => !begun(last).has(s));

      last = value;
      if (fresh.length > 0) {
        points.push({ at: i, when: "after", what: `${fresh} begun` });
      }
    }

    return write();
  });

  await asFarm(w, { stores, services: drivers([]) });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename runs");

  return { points, order: Object.keys(recordOf(w.stores).steps) };
};

// The farm's resume an hour on. `upTo`: a step it stops after marking
// done, its done mark landing and its answer lost.
const resume = (w, upTo = null) => {
  const stores = !upTo ? w.stores : watched(w.stores, async (i, name,
    method, key, value, write) => {
    const answer = await write();

    if (key === pathOf() && value?.steps?.[upTo]?.doneAt) {
      throw new Error("the run stops here");
    }

    return answer;
  });

  return jobsCli({ ...w, stores }, "resume", ["rename", keyOf()],
    { when: later(HOUR), envOf: ENV }).catch(() => null);
};

const MEANWHILE = {
  "finished the rename": (w) => resume(w),
  "went on past the stalled step": (w, step) => resume(w, step),
};

test("38 (the base's), as the rename has it: a run whose lease lapsed " +
  "wakes at each write and outside call of a step and lands nothing, " +
  "calls nothing again, and leaves the world as it stood.", async (t) => {
  quiet(t);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("no network in tests");
  });

  const { points, order } = await stallPoints(t);
  let worlds = 0;

  assert.ok(points.some((p) => p.when === "before")
    && points.some((p) => p.when === "after"), "stall points of each kind");
  for (const point of points) {
    for (const [name, meanwhile] of Object.entries(MEANWHILE)) {
      const where = `stalled ${point.when} write ${point.at} (${point.what}),` +
        ` then another run ${name}`;
      const w = await world(t);
      const calls = [];
      const woke = {};
      const stall = async () => {
        const step = stepIn(recordOf(w.stores), order);

        await meanwhile(w, step);
        woke.step = step;
        woke.world = snapshot(w.stores);
        woke.calls = calls.length;
        woke.sent = w.box.sent.length;
        woke.newStood = w.stores.customers.data.has(NEW_RECORD);
      };
      const stores = watched(w.stores, async (i, store, method, key, value,
        write) => {
        if (i === point.at && point.when === "before") await stall();

        const answer = await write();

        if (i === point.at && point.when === "after") await stall();

        return answer;
      });

      await asFarm(w, { stores, services: drivers(calls) });
      assert.ok(woke.world, `${where}: the stale run woke`);

      // A stale `record` create with no new record standing: base
      // property 37's case.
      if (woke.step === "record" && !woke.newStood) continue;
      worlds += 1;
      assert.equal(snapshot(w.stores), woke.world,
        `${where}: nothing of the stale run's landed`);
      assert.equal(calls.length, woke.calls,
        `${where}: no outside call again`);
      assert.equal(w.box.sent.length, woke.sent, `${where}: no mail again`);
    }
  }
  assert.ok(worlds > 0, "some stale run woke");
});

// A finished rename, its money at NEW, and NEW's ledger marked
// `movingFrom` OLD by that rename again, as a stale `markTarget` left
// it. `gone`: the rename's record deleted, as the sweep does.
const orphaned = async (t, { gone = false } = {}) => {
  const w = await world(t);

  await asFarm(w, { services: drivers([]) });

  const record = recordOf(w.stores);
  const ledger = await getLedger(w.stores, NEW);

  assert.equal(record?.end?.status, "done", "the rename finished");
  await w.stores.customers.set(`credit/${addressHash(NEW)}`, {
    ...ledger, movingFrom: OLD, movingBy: "rename",
    movingRun: record.createdAt,
  });
  if (gone) await w.stores.jobs.delete(pathOf());

  return w;
};

// The mark at NEW gone, and the money there.
const healed = async (w, where) => {
  const ledger = await getLedger(w.stores, NEW);

  assert.deepEqual([ledger?.movingFrom, ledger?.movingBy, ledger?.movingRun]
    .map((mark) => mark ?? null), [null, null, null],
  `${where}: the mark healed`);
  assert.deepEqual(await balances(w.stores, NEW), HELD,
    `${where}: the money at NEW`);
};

test("36 (the merge's), as the rename has it: a reader that meets a " +
  "`movingFrom` mark whose rename is over heals it.", async (t) => {
  for (const gone of [false, true]) {
    const over = gone ? "its record gone" : "its record ended";

    await t.test(`a balance read, ${over}`, async (s) => {
      quiet(s);

      const w = await orphaned(s, { gone });

      assert.deepEqual(await balances(w.stores, NEW), HELD,
        "the balance shown whole");
      await healed(w, "a balance read");
    });
    await t.test(`the jobs run, ${over}`, async (s) => {
      quiet(s);

      const w = await orphaned(s, { gone });

      await jobsAt(w, later(2 * HOUR));
      await healed(w, "the jobs run");
    });
  }
});
