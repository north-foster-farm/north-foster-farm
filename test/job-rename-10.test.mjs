// Criteria tests for the rename, criterion 14 as amended on 2026-12-16
// (docs/resumable-jobs.md, "Email change and the farm's rename"): a
// finished rename is answered `already` on a rerun only while nothing
// stands at the old address, no customer record, no ledger and no
// order under it. A new account there meets criterion 19 (today's
// words for an account at the new address), and a ledger or an order
// there with no record gets today's words for no account, "No such
// customer.", never `already`. Each with nothing written.
//
// Criterion 37 at today's merge, also here: with a rename live, a
// merge naming either of its addresses, from or into, is refused at
// once in the cell's words of the merge's criterion 27 matrix (the
// rename's 37 holds it): from NEW and into NEW "running", from OLD
// "busy" (the rename's busy words) and into OLD "moving"
// (`LedgerMoving`, as criterion 27 tested it). The live rename is
// Pat's own change cut at each write by a throw, a window wherever its
// record is live, before `record` included: such a rename ends
// `unstarted` (criterion 22) with the account still at OLD. The other
// party is Sam, a bystander with money and an order.
//
// Staged outside the suite (.ignored/author/) until the coordinator
// moves it to test/. The seams are test/job-rename.test.mjs's.
//
// Written from the document by an agent that does not build the job.
// What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeCustomer } from "../netlify/functions/lib/admin.mjs";
import { RENAME_BUSY } from "../netlify/functions/lib/closed-address.mjs";
import { grantCredit } from "../netlify/functions/lib/credit.mjs";
import {
  customerKey, getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { TZ } from "./giftcard-world.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  HELD, HOUR, MINUTE, NEW, OLD, ORDER, OTHER, SAM_HELD, accountAt, asFarm,
  askChange, balances, cutChange, cuts, follow, jobsAt, later, pathOf,
  recordOf, world,
} from "./job-rename-kit.mjs";

const NO_ACCOUNT = "No such customer.";
const TAKEN = `${NEW} already has an account. Nothing changed.`;

// What can stand at OLD once the rename has finished, each made after.
const MADE = {
  record: (w) => saveCustomer(w.stores,
    { email: OLD, name: "Someone else" }),
  ledger: (w) => grantCredit(w.stores, OLD, {
    amount: 500, now: later(MINUTE), timeZone: TZ,
    from: { group: "vff", round: "2026-12-06", kind: "host" },
  }),
  order: (w) => saveOrder(w.stores, {
    id: "NFF-2612-AGAIN", status: "fulfilled",
    submittedAt: later(MINUTE).toISOString(),
    customer: { name: "Someone Else", email: OLD, phone: "" },
    lines: [], totals: { total: 400 },
  }, later(MINUTE)),
};

// The farm's rerun once the rename has finished and `made` stands at
// OLD: its answer, and whether it wrote nothing outside the jobs store.
const rerunWith = async (t, made) => {
  quiet(t);

  const w = await world(t);

  assert.equal((await asFarm(w)).error, undefined, "renamed");
  for (const what of made) await MADE[what](w);

  const { jobs, ...domain } = w.stores;
  const before = snapshot(domain);
  const again = await asFarm(w, { when: later(5 * MINUTE) });

  assert.ok(jobs, "the jobs store holds the base's own record");

  return { again, unchanged: snapshot(domain) === before };
};

// A rerun refused in `words`, never `already`, with nothing written.
const refusedIn = async (t, made, words) => {
  const { again, unchanged } = await rerunWith(t, made);

  assert.equal(again.error?.message, words, "refused in today's words");
  assert.doesNotMatch(JSON.stringify(again.value ?? null), /already/,
    "never `already`");
  assert.ok(unchanged, "nothing written");
};

test("14, amended. A finished rename is answered `already` on a rerun " +
  "only while no customer record, ledger or order stands at the old " +
  "address, with nothing written.", async (t) => {
  await t.test("nothing at the old address: `already`", async (s) => {
    const { again, unchanged } = await rerunWith(s, []);

    assert.equal(again.error, undefined, "the rerun answers");
    assert.match(JSON.stringify(again.value), /already/, "already");
    assert.ok(unchanged, "nothing written");
  });

  await t.test("a new account there: criterion 19's words", (s) =>
    refusedIn(s, ["record"], TAKEN));

  await t.test("a ledger there with no record: today's words for no " +
    "account", (s) => refusedIn(s, ["ledger"], NO_ACCOUNT));

  await t.test("an order there with no record: today's words for no " +
    "account", (s) => refusedIn(s, ["order"], NO_ACCOUNT));

  await t.test("a record, a ledger and an order there: criterion 19's " +
    "words", (s) => refusedIn(s, ["record", "ledger", "order"], TAKEN));
});

// The farm's words for a merge naming an address in a live rename (the
// merge's criterion 27, "running", a draft for James).
const runningWords = (email) => `${email} is part of a rename that is ` +
  "still running. Finish it first: bin/nff jobs stuck lists it. Nothing " +
  "changed.";
// Today's words for a ledger mid-move ("moving").
const movingWords = (email) => `The credit of ${email} is moving to ` +
  "another address. Finish that move first. Nothing changed.";
const NONE = { credit: 0, giftCard: 0 };

// Resend and Square, never reached here.
const offline = new Proxy({}, {
  get: () => async () => {
    throw new Error("offline");
  },
});

// `bin/nff customers merge <from> <into> --apply` at `when`.
// -> its error's words, or null
const merge = (w, from, into, when) => {
  w.time(when);

  return mergeCustomer(w.stores, from, into, {
    apply: true, by: "farmhand", now: when, square: offline, news: offline,
  }).then(() => null, (error) => error.message);
};

// The four merges, each with its cell's words while the rename is live
// (the merge's criterion 27 matrix, its row "rename from" or "rename
// to"), and today's answer once the rename has ended: `done`, with the
// account at NEW, or `unstarted` (criterion 22), with it still at OLD.
const MERGES = {
  "from NEW": { from: NEW, into: OTHER, words: runningWords(NEW),
    after: { done: null, unstarted: "No such customer." } },
  "into NEW": { from: OTHER, into: NEW, words: runningWords(NEW),
    after: { done: null,
      unstarted: `${NEW} has no account to merge into. Nothing changed.` } },
  "from OLD": { from: OLD, into: OTHER, words: RENAME_BUSY,
    after: { done: "No such customer.", unstarted: null } },
  "into OLD": { from: OTHER, into: OLD, words: movingWords(OLD),
    after: { done: `${OLD} has no account to merge into. Nothing changed.`,
      unstarted: null } },
};

// Where Pat's change, followed, makes its writes, by number: `record`,
// the write that makes the new record (the `record` step's first,
// criterion 22); `drop`, the delete of the old record (`drop-record`,
// criterion 28); and `end`, the job record's end mark.
const writesOf = async (t) => {
  const w = await world(t);
  const writes = [];
  const logged = Object.fromEntries(Object.entries(w.stores)
    .map(([name, store]) => [name, !(store?.data instanceof Map) ? store
      : { ...store, ...Object.fromEntries(["set", "create", "swap",
        "delete"].map((method) => [method, (key, value, ...rest) => {
        writes.push({
          method, at: `${name} ${key}`, ended: Boolean(value?.end),
          tombstone: value?.tombstone === true,
        });

        return store[method](key, value, ...rest);
      }])) }]));

  assert.equal((await askChange(w)).status, 200, "the link goes");
  await follow(w, { stores: logged, session: w.session });

  const find = (pick) => writes.findIndex(pick) + 1;
  const marks = {
    record: find((x) => x.method === "create"
      && x.at === `customers ${customerKey(NEW)}`),
    // The old record's end: its swap to a tombstone (base property 38).
    drop: find((x) => x.method === "swap" && x.tombstone
      && x.at === `customers ${customerKey(OLD)}`),
    end: find((x) => x.at === `jobs ${pathOf(OLD)}` && x.ended),
  };

  assert.ok(marks.record > 0 && marks.drop > marks.record
    && marks.end > marks.drop, "the change makes each write");

  return marks;
};

// How the rename ends after a throw at write `at`: `unstarted` at or
// before the record's write (criterion 22), `finished` after the old
// record's delete landed and before the end mark (criterion 28), and
// `done` otherwise.
const endOf = (at, { record, drop, end }) => {
  if (at <= record) return "unstarted";

  return at > drop && at <= end ? "finished" : "done";
};

// Criterion 22's end: nothing moved, the account whole at OLD.
const unstarted = async (w, where) => {
  assert.deepEqual(recordOf(w.stores)?.end?.reason, "unstarted",
    `${where}: the rename ended unstarted`);
  assert.deepEqual(await balances(w.stores, OLD), HELD,
    `${where}: the money whole at OLD`);
  assert.equal((await getOrder(w.stores, ORDER))?.customer?.email, OLD,
    `${where}: the order OLD's`);
  assert.ok(await getCustomer(w.stores, OLD), `${where}: OLD's account`);
  assert.equal(await getCustomer(w.stores, NEW), null,
    `${where}: no record at NEW`);
  assert.deepEqual(await balances(w.stores, NEW), NONE,
    `${where}: nothing at NEW`);
};

// The job's end once every step ran: `done`, or `ended` `finished`
// (criterion 28). The account whole at NEW, OLD free.
const moved = async (w, where, end) => {
  const mark = recordOf(w.stores)?.end;

  assert.deepEqual(end === "done" ? [mark?.status] : [mark?.status,
    mark?.reason], end === "done" ? ["done"] : ["ended", "finished"],
  `${where}: the rename ${end}`);
  assert.deepEqual(await balances(w.stores, NEW), HELD,
    `${where}: the money whole at NEW`);
  assert.equal((await getOrder(w.stores, ORDER))?.customer?.email, NEW,
    `${where}: the order NEW's`);
  assert.ok(await getCustomer(w.stores, NEW), `${where}: NEW's account`);
  assert.equal(await getCustomer(w.stores, OLD), null,
    `${where}: no record at OLD`);
  assert.deepEqual(await balances(w.stores, OLD), NONE,
    `${where}: nothing at OLD`);
};

// The jobs until the rename ends.
const finish = async (w) => {
  for (const minutes of [15, 40, 90, 180, 360]) {
    if (recordOf(w.stores)?.end) break;
    await jobsAt(w, later(minutes * MINUTE));
  }
};

const mergeInWindows = async (t, { from, into, words, after }) => {
  quiet(t);

  let windows = 0;
  const marks = await writesOf(t);

  for (const cut of (await cuts()).filter((c) => c.mode === "throw")) {
    const w = await world(t);
    const end = endOf(cut.at, marks);
    const where = `cut at write ${cut.at}, ${end}`;

    await accountAt(w, OTHER);
    await cutChange(w, cut);

    const live = recordOf(w.stores);

    // Only a cut that leaves the rename live is a window.
    if (!live || live.end) continue;
    windows += 1;

    const before = snapshot(w.stores);

    assert.equal(await merge(w, from, into, later(MINUTE)), words,
      `${where}: refused in the cell's words`);
    assert.equal(snapshot(w.stores), before, `${where}: nothing written`);

    await finish(w);
    await (end === "unstarted" ? unstarted(w, where)
      : moved(w, where, end));
    assert.deepEqual(await balances(w.stores, OTHER), SAM_HELD,
      `${where}: the bystander's money untouched`);
    assert.ok(await getCustomer(w.stores, OTHER),
      `${where}: the bystander's account untouched`);

    assert.equal(await merge(w, from, into, later(8 * HOUR)),
      after[end === "unstarted" ? end : "done"],
      `${where}: the same merge after the end, as today`);
  }
  assert.ok(windows > 0, "some cut leaves the rename live");
};

test("37, today's merge. With a rename live, a merge from or into " +
  "either of its addresses is refused in the matrix's words with " +
  "nothing written, the rename finishes whole at the new address, and " +
  "the same merge after it ends answers as today.", async (t) => {
  for (const [name, cell] of Object.entries(MERGES)) {
    await t.test(name, (s) => mergeInWindows(s, cell));
  }
});
