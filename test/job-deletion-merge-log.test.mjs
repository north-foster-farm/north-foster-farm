// The deletion's scrub of a merge's audit record as the merge job
// writes it (lib/merge-job.mjs step 14), not a seeded copy: a real
// merge runs, then a deletion of its target, or of its source made
// again since. The implementer's own test, beside the criteria tests
// in test/job-deletion-4.test.mjs, which seed the record.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { refOf } from "../netlify/functions/lib/group-log.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { refuseMergedAway } from "../netlify/functions/lib/merge-job.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import {
  ENV, FROM, HOUR, INTO, LATER, ended, jobOf, merge, world,
} from "./job-merge-kit.mjs";

const AFTER = new Date(LATER.getTime() + 2 * HOUR);
const PREFIX = `merge-log/${addressHash(FROM)}/`;
const unreached = async () => {
  throw new Error("no network in this test");
};

// The world with FROM merged into INTO, no money moved, and the job
// ended. -> { w, key, was }, the merge's audit record and its key
const merged = async () => {
  const w = await world({ balances: 0 });

  await merge(w);
  assert.ok(ended(await jobOf(w)), "set up: the merge ended");

  const [{ key }] = await w.stores.orders.list(PREFIX);

  return { w, key, was: await w.stores.orders.get(key) };
};

// `email`'s deletion from the farm's command, run through.
const forget = async (w, email) => {
  const result = await forgetCustomer(w.stores, email, {
    apply: true, env: ENV, now: AFTER, mail: w.box.mail, by: "farmhand",
    runner: "cli", fetchImpl: unreached,
  });

  assert.equal(result.ok, true, `set up: ${email} deleted`);
};

// The record stands, forgotten, with no part of `email` in it, and the
// other party kept.
const scrubbedOf = (now, was, email, [gone, kept]) => {
  assert.equal(now.forgotten, true, "marked forgotten");
  assert.equal(now[gone], "", "the address blanked");
  assert.equal(now.refs?.[gone], undefined, "its ref dropped");
  assert.deepEqual([now[kept], now.refs?.[kept]],
    [was[kept], was.refs[kept]], "the other party kept");
  assert.deepEqual([now.event, now.at, now.id, now.orders, now.run],
    [was.event, was.at, was.id, was.orders, was.run],
    "the act, its date and its counts kept");

  const text = JSON.stringify(now).toLowerCase();

  for (const part of [email, maskEmail(email), refOf(email)]) {
    assert.ok(!text.includes(part.toLowerCase()), "no part of the address");
  }
};

test("a deletion of a merge's target scrubs the merge's own audit record",
  async () => {
    const { w, key, was } = await merged();

    assert.deepEqual([was.refs.record, was.refs.target],
      [refOf(FROM), refOf(INTO)], "set up: the record names both by ref");
    await forget(w, INTO);
    scrubbedOf(await w.stores.orders.get(key), was, INTO,
      ["target", "record"]);
  });

test("a deletion of a merge's source made again scrubs the record, and " +
  "a grant there is no longer refused as merged away", async () => {
  const { w, key, was } = await merged();

  await assert.rejects(refuseMergedAway(w.stores, FROM, {
    newAddress: false }), /was merged into/, "set up: refused before");
  await saveCustomer(w.stores, { email: FROM, name: "Pat Again" });
  await forget(w, FROM);
  scrubbedOf(await w.stores.orders.get(key), was, FROM,
    ["record", "target"]);
  await refuseMergedAway(w.stores, FROM, { newAddress: false });
});
