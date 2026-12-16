// The implementer's own tests of lib/move-party.mjs, the one party
// check of the three moving jobs (#1044, the rename's criterion 37 and
// the merge's 27). The criteria tests are job-rename-8 and the merge's
// and deletion's; these hold the helper's lock and roles.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  freeParty, liveMove, partyOf, takeParty,
} from "../netlify/functions/lib/move-party.mjs";

const A = "a@example.com";
const B = "b@example.com";
const C = "c@example.com";
const T = "2026-12-16T12:00:00.000Z";

// A jobs store of `records`, each `{ name, from, to?, ... }`.
const storesOf = (records) => {
  const data = new Map(records.map(({ name, from, to, ...rest }) => [
    `job/${name}/${addressHash(from)}`,
    { name, key: addressHash(from), createdAt: T, steps: {},
      subject: to ? { to: addressHash(to) } : {}, end: null, ...rest },
  ]));

  return { jobs: {
    get: async (key) => data.get(key) ?? null,
    list: async (prefix) => [...data.keys()]
      .filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
  } };
};

test("an address is found in either role of a live move, never an " +
  "ended one", async () => {
  const stores = storesOf([{ name: "rename", from: A, to: B },
    { name: "merge", from: C, to: B, end: { status: "done" } }]);

  assert.deepEqual(await liveMove(stores, A), { job: "rename", role: "from" });
  assert.deepEqual(await liveMove(stores, B), { job: "rename", role: "to" });
  assert.equal(await liveMove(stores, C), null);
  assert.deepEqual(await partyOf(stores, [C, B]),
    { side: 1, job: "rename", role: "to" });
});

test("the asker's own record is never its party", async () => {
  const stores = storesOf([{ name: "rename", from: A, to: B }]);
  const self = await stores.jobs.get(`job/rename/${addressHash(A)}`);

  assert.equal(await partyOf(stores, [A, B], { self }), null);
});

test("asked from a start, a record no step of which has begun is no " +
  "move: its lock decides", async () => {
  const stores = storesOf([{ name: "rename", from: A, to: B },
    { name: "rename", from: C, to: B }]);
  const asker = async (from) => stores.jobs.get(
    `job/rename/${addressHash(from)}`);

  assert.equal(await liveMove(stores, B, { self: await asker(A) }), null);
  assert.equal(await liveMove(stores, B, { self: await asker(C) }), null);

  (await asker(C)).steps = { record: { startedAt: T } };
  assert.deepEqual(await liveMove(stores, B, { self: await asker(A) }),
    { job: "rename", role: "to" });
});

// A jobs store with `create`, `getTagged`, `swap` and `delete`.
const lockStores = (records) => {
  const stores = storesOf(records);
  const data = new Map();
  const tags = new Map();
  const { get } = stores.jobs;
  let n = 0;
  const put = (key, value) => {
    data.set(key, value);
    n += 1;
    tags.set(key, `t${n}`);
  };

  Object.assign(stores.jobs, {
    data,
    get: async (key) => (data.has(key) ? data.get(key) : get(key)),
    create: async (key, value) => !data.has(key) && (put(key, value), true),
    // A job record not yet written here is read from the records, as
    // first written (etag "t0"), so a taker can end it by swap.
    getTagged: async (key) => {
      if (data.has(key)) return { value: data.get(key), etag: tags.get(key) };

      const value = await get(key);

      return value ? { value, etag: "t0" } : null;
    },
    swap: async (key, value, etag) => (tags.get(key) ?? "t0") === etag
      && (put(key, value), true),
    delete: async (key) => {
      data.delete(key);
    },
  });

  return stores;
};
const lockAt = (stores, email) => stores.jobs.data
  .get(`move-party/${addressHash(email)}`) ?? null;

test("the lock: one holder per address, a loser lets go of what it took, " +
  "and a finished holder is taken over", async () => {
  const later = "2099-01-01T00:00:00.000Z";
  const stores = lockStores([{ name: "rename", from: A, to: B,
    claim: { until: later, ended: false } },
  { name: "merge", from: C, to: B, claim: { until: later, ended: false } }]);
  const rename = await stores.jobs.get(`job/rename/${addressHash(A)}`);
  const merge = await stores.jobs.get(`job/merge/${addressHash(C)}`);

  assert.equal(await takeParty(stores, rename, [[A, "from"], [B, "to"]]),
    null);
  assert.equal(await takeParty(stores, rename, [[A, "from"], [B, "to"]]),
    null, "its own record carries on");
  assert.deepEqual(await takeParty(stores, merge, [[C, "from"], [B, "to"]]),
    { side: 1, job: "rename", role: "to" });
  assert.equal(lockAt(stores, C), null, "the loser holds no lock");

  rename.claim = { until: T, ended: true };
  rename.steps = { record: { startedAt: T } };
  assert.deepEqual(await takeParty(stores, merge, [[C, "from"], [B, "to"]]),
    { side: 1, job: "rename", role: "to" }, "a begun holder holds");
  rename.steps = {};
  assert.equal(await takeParty(stores, merge, [[C, "from"], [B, "to"]]),
    null, "one that began nothing, with no run on it, is taken over");
  assert.equal(lockAt(stores, B).path, `job/merge/${addressHash(C)}`);

  merge.claim = { until: T, ended: true };
  merge.steps = { freeze: { startedAt: T } };
  assert.deepEqual(await takeParty(stores, rename, [[A, "from"], [B, "to"]]),
    { side: 1, job: "merge", role: "to" }, "and its own rerun then loses");
  merge.end = { status: "done" };
  assert.equal(await takeParty(stores, rename, [[A, "from"], [B, "to"]]),
    null, "a finished holder's lock is taken over");
  assert.equal(lockAt(stores, B).path, `job/rename/${addressHash(A)}`);
  rename.end = { status: "done" };
  assert.equal(await takeParty(stores, merge, [[C, "from"], [B, "to"]]),
    null, "and taken back");
  assert.equal(lockAt(stores, B).path, `job/merge/${addressHash(C)}`);

  await freeParty(stores, rename);
  assert.ok(lockAt(stores, B), "another's lock is never freed");
  await freeParty(stores, merge);
  assert.deepEqual([lockAt(stores, B), lockAt(stores, C)], [null, null]);
});
