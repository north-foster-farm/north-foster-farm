// Criteria tests for phase 3 of #1044, round 5: one move at a time per
// address (docs/resumable-jobs.md, "Email change and the farm's
// rename", criterion 37, which holds the merge's criterion 27, its rule,
// matrix and race, for the rename too; as of 2026-12-16). Criteria 2 to
// 36 are test/job-rename.test.mjs and -2 to -7, whose headers name the
// seams. Beyond those:
// - The live move is Pat's own change, OLD to NEW, cut at each write
//   that leaves OLD closed (the kit's `inEachWindow`), or the farm's
//   rename cut at a write; the second move is the farm's rename, `bin/
//   nff customers rename <from> <to> --apply`, as lib/admin.mjs
//   `renameCustomer` runs it.
// - The matrix's cells with a merge in them are the merge's tests, and
//   those with a deletion the deletion's (its criterion 23). Here are
//   the four where both moves are renames.
// - "Wrote nothing" is every store but the jobs store's claim marks
//   unchanged: the snapshot of the stores before and after.
//
// Written from the document by an agent that does not build the job.
// What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { RENAME_BUSY } from "../netlify/functions/lib/admin.mjs";
import { creditKey } from "../netlify/functions/lib/credit.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  HELD, HOUR, MINUTE, NEW, OLD, SAM_HELD, THIRD, accountAt, asFarm,
  balances, cutChange, cuts, inEachWindow, jobsAt, later, pathOf, recordOf,
  world,
} from "./job-rename-kit.mjs";
import { beforeWrite } from "./job-steps.mjs";

const takenWords = (email) => `${email} already has an account. ` +
  "Nothing changed.";
// The farm's words for a running move (a draft for James).
const runningWords = (email) => `${email} is part of a rename that is ` +
  "still running. Finish it first: bin/nff jobs stuck lists it. Nothing " +
  "changed.";
const ADDRESSES = [OLD, NEW, THIRD];

// Every record of every store, by store and key, as JSON.
const keysOf = (w) => new Map(Object.entries(w.stores)
  .filter(([, store]) => store?.data instanceof Map)
  .flatMap(([name, store]) => [...store.data]
    .map(([key, value]) => [`${name} ${key}`, JSON.stringify(value)])));

// The records written since `before`. -> their store and key
const changed = (w, before) => {
  const now = keysOf(w);

  return [...new Set([...before.keys(), ...now.keys()])]
    .filter((key) => before.get(key) !== now.get(key)).sort();
};

// The farm's rename from `from` to `to`, held to a refusal in `words`
// that writes nothing. `same`: the live move is the job at `from`
// itself, which the refusal leaves as it was.
const refused = async (w, where, { from, to, words, same = false }) => {
  const before = keysOf(w);
  const { error } = await asFarm(w, { from, to, when: later(MINUTE) });

  const own = `jobs ${pathOf(from)}`;
  const record = recordOf(w.stores, from);

  assert.equal(error?.message, words, `${where}: ${from} to ${to}`);
  // Only its own job record, ended, as the base writes a refusal, or,
  // for the same job, nothing at all.
  assert.deepEqual(changed(w, before)
    .filter((key) => same || key !== own), [], `${where}: nothing written`);
  if (!same) {
    assert.ok(!record || record.end, `${where}: no live move from ${from}`);
  }
};

test("37. One move at a time per address: a rename whose address is a " +
  "party to a live rename, in either role, is refused at `start` in the " +
  "matrix's words with nothing written.", async (t) => {
  quiet(t);

  await t.test("rename from, then rename from: the same job", (s) =>
    inEachWindow(s, () => null, async (w, where) => {
      await refused(w, where, {
        from: OLD, to: THIRD, words: RENAME_BUSY, same: true,
      });

      const again = await asFarm(w, { when: later(2 * MINUTE) });

      assert.equal(again.error, undefined, `${where}: the same input runs`);
    }));

  await t.test("rename from, then rename to: taken", (s) =>
    inEachWindow(s, (w) => accountAt(w, THIRD, "Pat Third"),
      (w, where) => refused(w, where,
        { from: THIRD, to: OLD, words: takenWords(OLD) })));

  await t.test("rename to, then rename from: running", (s) =>
    inEachWindow(s, () => null, (w, where) => refused(w, where,
      { from: NEW, to: THIRD, words: runningWords(NEW) })));

  await t.test("rename to, then rename to: taken", (s) =>
    inEachWindow(s, (w) => accountAt(w, THIRD, "Pat Third"),
      (w, where) => refused(w, where,
        { from: THIRD, to: NEW, words: takenWords(NEW) })));
});

// Each address's ledger as stored, or null.
const ledgerOf = (w, email) => w.stores.customers.data.get(creditKey(email))
  ?? null;

// The jobs run until every rename named here has ended, or, where
// `parks` allows, parked.
const allEnd = async (w, from, { parks = false, where = "" } = {}) => {
  const over = (record) => !record || record.end
    || (parks && record.parked);

  for (const hours of [0.25, 0.75, 1.5, 3, 6, 12]) {
    if (ADDRESSES.every((email) => over(recordOf(w.stores, email)))) break;
    await jobsAt(w, later(hours * HOUR, from));
  }
  for (const email of ADDRESSES) {
    const record = recordOf(w.stores, email);

    assert.ok(over(record), `${where}: the rename from ${email} over: ${
      JSON.stringify(record?.parked ?? record?.end ?? null)}`);
  }
};

// Every dollar at exactly one address and no ledger frozen.
const once = async (w, where, total) => {
  const held = [];

  for (const email of ADDRESSES) {
    const { credit, giftCard } = await balances(w.stores, email);
    const ledger = ledgerOf(w, email);

    if (credit + giftCard > 0) held.push([email, credit + giftCard]);
    assert.deepEqual([ledger?.movingTo, ledger?.movingFrom, ledger?.closing]
      .map((mark) => mark ?? null), [null, null, null],
    `${where}: ${email}'s ledger not frozen`);
  }
  assert.equal(held.length, 1, `${where}: at exactly one address ` +
    `(${JSON.stringify(held)})`);
  assert.equal(held[0][1], total, `${where}: every dollar of it`);
};

test("37, a chain. A rename OLD to NEW cut at each write, then the farm's " +
  "NEW to THIRD and THIRD to OLD: once every job has ended, every dollar " +
  "is at exactly one address and no ledger is frozen.", async (t) => {
  quiet(t);

  const total = HELD.credit + HELD.giftCard;

  for (const cut of await cuts()) {
    const w = await world(t);
    const where = `cut at write ${cut.at} (${cut.mode})`;

    await cutChange(w, cut);
    await asFarm(w, { from: NEW, to: THIRD, when: later(MINUTE) });
    await asFarm(w, { from: THIRD, to: OLD, when: later(2 * MINUTE) });
    await allEnd(w, later(2 * MINUTE), { where });
    await once(w, where, total);
  }
});

test("37, the race. Two farm renames into one new address, started at " +
  "once from two accounts: exactly one wins, the other moves nothing, " +
  "and each account's money ends whole at one address.", async (t) => {
  quiet(t);

  const RACES = {
    "started together": async (w) => Promise.all([
      asFarm(w, { from: OLD, to: NEW }),
      asFarm(w, { from: THIRD, to: NEW }),
    ]),
    // Both pass `start`'s read: the other runs whole after ours's
    // `start` read and before its first write.
    "the other between our start and its first write": async (w) => {
      let theirs = null;
      const ours = await asFarm(w, { stores: beforeWrite(w.stores, 1,
        async () => {
          theirs = await asFarm(w, { from: THIRD, to: NEW });
        }) });

      assert.ok(theirs, "the other ran in between");

      return [ours, theirs];
    },
  };

  for (const [mode, race] of Object.entries(RACES)) {
    await t.test(mode, async (s) => {
      const w = await world(s);

      await accountAt(w, THIRD, "Pat Third");

      const [ours, theirs] = await race(w);

      await allEnd(w, later(MINUTE), { parks: true, where: mode });

      const won = [OLD, THIRD].filter((email) =>
        recordOf(w.stores, email)?.end?.status === "done");

      assert.equal(won.length, 1, `${mode}: exactly one wins ` +
        `(${JSON.stringify([ours.error?.message, theirs.error?.message])})`);

      const winner = won[0];
      const loser = winner === OLD ? THIRD : OLD;
      const sums = async (email) => {
        const { credit, giftCard } = await balances(w.stores, email);

        return credit + giftCard;
      };
      const own = { [OLD]: HELD.credit + HELD.giftCard,
        [THIRD]: SAM_HELD.credit + SAM_HELD.giftCard };

      assert.equal(await sums(NEW), own[winner],
        `${mode}: the winner's at NEW`);
      assert.equal(await sums(winner), 0, `${mode}: none left at the winner`);
      assert.equal(await sums(loser), own[loser],
        `${mode}: the other's whole at its own address`);
      assert.ok([null, "move-refused"].includes(recordOf(w.stores, loser)
        ?.parked?.reason ?? null), `${mode}: the other refused or parked ` +
        "`move-refused`");
      for (const email of [...ADDRESSES]) {
        const ledger = ledgerOf(w, email);

        assert.deepEqual([ledger?.movingTo, ledger?.movingFrom,
          ledger?.closing].map((mark) => mark ?? null), [null, null, null],
        `${mode}: ${email}'s ledger not frozen`);
      }
    });
  }
});
