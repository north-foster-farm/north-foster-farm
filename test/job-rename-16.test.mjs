// Criteria tests for the base's property 38 as it reads from QA's fifth
// look, 2026-12-16 (docs/resumable-jobs.md: "A call that cannot be
// undone is always recorded" and "The cost is accepted"), as the rename
// has it. Written from the document by an agent that does not build the
// job. The seams, beyond the document's words:
// - The rename's outside calls are Resend's `moveContact`, Square's
//   `renameCustomerEmail` (its drivers) and the notice's mail, sent when
//   the rename is asked with `notify`. Their effects are kept by fakes:
//   a contact or customer moved only where it stands at the old address,
//   and an email counted once per idempotency key (Resend holds one for
//   a day).
// - A run "fenced between a call's success and its record" stalls just
//   after the call answers, while the farm's `customers rename
//   --resume`, an hour on, takes the job over and finishes it. The world
//   is every store but the jobs store, its times, ids and etags left
//   out.
// - "The same flow with `fence: false`" is the rename's job made again
//   by `defineJob` with `fence: false` and run by `runJob` with the
//   options lib/admin.mjs `renameCustomer` gives it. A read is a store's
//   `get`, `getTagged` or `list`, and a lost swap one that answers false.

import assert from "node:assert/strict";
import { test } from "node:test";

import { defineJob, runJob } from "../netlify/functions/lib/job-base.mjs";
import { RENAME } from "../netlify/functions/lib/rename-job.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  ENV, HOUR, NEW, NOW, OLD, asFarm, later, lettersTo, recordOf, world,
} from "./job-rename-kit.mjs";

const WRITES = ["set", "create", "swap", "delete"];
const READS = ["get", "getTagged", "list"];

// Fakes of Resend and Square that keep what each call did: `effects`,
// one entry per contact or customer moved. `after(kind)` is awaited
// once a call has answered, before its answer goes back.
const services = (after = async () => {}) => {
  const at = { resend: new Set([OLD]), square: new Set([OLD]) };
  const effects = [];
  const calls = [];
  const move = (kind, answer) => async (from, to) => {
    calls.push(kind);
    if (at[kind].has(from)) {
      at[kind].delete(from);
      at[kind].add(to);
      effects.push(`${kind} ${from} -> ${to}`);
    }
    await after(kind);

    return answer;
  };

  return {
    effects, calls,
    drivers: {
      news: { moveContact: move("resend", "moved") },
      square: { renameCustomerEmail: move("square", "renamed") },
    },
  };
};

// The world as a rerun rebuilds it: every store but the jobs store,
// with times, ids and etags left out.
const worldOf = (w) => {
  const rest = Object.fromEntries(Object.entries(w.stores)
    .filter(([name]) => name !== "jobs"));

  return snapshot(rest)
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<time>")
    .replace(/\b1\d{12}\b/g, "<ms>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "<id>")
    .replace(/"renamedEtag":"[^"]*"/g, '"renamedEtag":"<etag>"');
};

// The rename asked with its notice, uncut. -> what it left
const uncut = async (t) => {
  const w = await world(t);
  const fakes = services();

  await asFarm(w, { services: { ...fakes.drivers, notify: true } });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename runs");

  return { world: worldOf(w), effects: fakes.effects,
    letters: [lettersTo(w, OLD), lettersTo(w, NEW)] };
};

test("38 (the base's, a call that cannot be undone): a rename fenced " +
  "just after Resend, Square or its notice answered, then taken over, " +
  "ends in the uncut rename's world with no call's effect doubled.",
async (t) => {
  quiet(t);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("no network in tests");
  });

  for (const kind of ["resend", "square", "mail"]) {
    await t.test(`stopped after ${kind} answered`, async (s) => {
      const plain = await uncut(s);

      assert.deepEqual(plain.letters, [1, 0], "the uncut rename's notice");

      const w = await world(s);
      let woke = false;
      const meanwhile = async (what) => {
        if (what !== kind || woke) return;
        woke = true;
        await asFarm(w, { when: later(HOUR), resume: true,
          services: { ...fakes.drivers, notify: true } });
      };
      const fakes = services(meanwhile);
      const mail = async (message) => {
        const answer = await w.box.mail(message);

        await meanwhile("mail");

        return answer;
      };

      await asFarm(w, { mail, services: { ...fakes.drivers, notify: true } });
      assert.ok(woke, `the run was stopped after ${kind}`);
      assert.equal(recordOf(w.stores)?.end?.status, "done",
        "the takeover finished the rename");
      assert.equal(worldOf(w), plain.world, "the uncut rename's world");
      assert.deepEqual(fakes.effects, plain.effects,
        "Resend's contact and Square's customer moved once");
      assert.deepEqual([lettersTo(w, OLD), lettersTo(w, NEW)], plain.letters,
        "one notice");
    });
  }
});

// `stores` with every read, write, outside call and lost swap counted
// in `count`.
const counting = (stores, count) => Object.fromEntries(Object.entries(stores)
  .map(([name, store]) => [name, !(store?.data instanceof Map) ? store : {
    ...store,
    ...Object.fromEntries(READS.map((method) => [method, (...args) => {
      count.reads += 1;

      return store[method](...args);
    }])),
    ...Object.fromEntries(WRITES.map((method) => [method,
      async (...args) => {
        if (name !== "jobs") count.writes += 1;

        const answer = await store[method](...args);

        if (method === "swap" && answer === false) count.lost += 1;

        return answer;
      }])),
  }]));

// One rename of Pat by `job`, as lib/admin.mjs runs it, counted.
const countedRun = async (t, job) => {
  const w = await world(t);
  const count = { reads: 0, writes: 0, lost: 0, calls: 0 };
  const fakes = services(async () => {
    count.calls += 1;
  });
  const result = await runJob(counting(w.stores, count), job,
    { from: OLD, to: NEW, notify: true }, {
      runner: "cli", resume: false, env: ENV, by: "farmhand",
      now: () => NOW, clock: () => NOW,
      mail: async (message) => {
        count.calls += 1;

        return w.box.mail(message);
      },
      drivers: { ...fakes.drivers, fetchImpl: globalThis.fetch },
    });

  assert.equal(result.status, "done", `${job.name} runs`);

  return { count, world: worldOf(w) };
};

test("38 (the base's, the cost): a rename's reads, fenced, are at most " +
  "the same rename's reads with `fence: false`, plus twice its writes " +
  "outside the jobs store, plus its outside calls, plus twice its lost " +
  "swaps.", async (t) => {
  quiet(t);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("no network in tests");
  });

  const unfenced = defineJob({ ...RENAME, fence: false });
  const fenced = await countedRun(t, RENAME);
  const bare = await countedRun(t, unfenced);
  const { reads, writes, calls, lost } = fenced.count;
  const ceiling = bare.count.reads + 2 * writes + calls + 2 * lost;

  assert.equal(fenced.world, bare.world, "the same rename either way");
  assert.ok(writes > 0 && calls > 0, "the rename writes and calls out");
  assert.ok(reads <= ceiling, `${reads} fenced reads, at most ${ceiling} ` +
    `(${bare.count.reads} unfenced, ${writes} writes, ${calls} calls, ` +
    `${lost} lost swaps)`);
});
