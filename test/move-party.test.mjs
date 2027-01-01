// The implementer's own tests of lib/move-party.mjs, the one party
// check of the three moving jobs (#1044, the rename's criterion 37 and
// the merge's 27). The criteria tests are job-rename-8 and the merge's
// and deletion's; these hold the helper's tie-break and roles.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { liveMove, partyOf } from "../netlify/functions/lib/move-party.mjs";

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

test("of two starts at once, the later-made record gives way until it " +
  "begins a step", async () => {
  const stores = storesOf([{ name: "rename", from: A, to: B },
    { name: "rename", from: C, to: B }]);
  const [first, second] = [A, C].map((from) =>
    `job/rename/${addressHash(from)}`).sort();
  const asker = async (path) => stores.jobs.get(path);

  // Same createdAt: the path decides, so exactly one passes.
  assert.equal(await liveMove(stores, B, { self: await asker(first) }),
    null);
  assert.deepEqual(await liveMove(stores, B,
    { self: await asker(second) }), { job: "rename", role: "to" });

  (await asker(second)).steps = { record: { startedAt: T } };
  assert.deepEqual(await liveMove(stores, B,
    { self: await asker(first) }), { job: "rename", role: "to" });
});
