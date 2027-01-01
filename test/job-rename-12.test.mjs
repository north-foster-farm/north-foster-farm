// Criteria tests for the rename's criterion 38 and the base's property
// 37 (docs/resumable-jobs.md, 2026-12-16): what the farm's
// `bin/nff jobs drop rename <key>` does at every window of a rename.
// Written from the document by an agent that does not build the job.
// - A window is any cut of the farm's rename of Pat from OLD to NEW, at
//   any write and by a refused write or a lost answer, that leaves its
//   record live. It is past the line (base property 37) once its first
//   outside write has landed, read from the store: the tagged new
//   record at NEW stands, or a step after `record` has begun or been
//   marked done. A `record` begun whose write was refused is before it.
// - The refusal's words are criterion 38's, the command in them naming
//   this record's key, so that it runs.
// - The drop is asked an hour on, when no run holds the record.

import assert from "node:assert/strict";
import { test } from "node:test";

import { getLedger } from "../netlify/functions/lib/credit.mjs";
import { getCustomer, ordersFor } from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { jobsCli } from "./job-cardsend-kit.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, NEW, OLD, ORDER, asFarm, balances, keyOf, later,
  recordOf, world,
} from "./job-rename-kit.mjs";

const NONE = { credit: 0, giftCard: 0 };
const REFUSED = "This rename has started moving the account, and " +
  "dropping it would leave it half moved. Nothing changed. Run bin/nff " +
  `jobs resume rename ${keyOf()} to finish it.`;

// Every store but the jobs store, whose records and locks are the
// jobs' own.
const domain = (stores) => {
  const { jobs, ...rest } = stores;

  return jobs ? snapshot(rest) : snapshot(stores);
};

// `stores` with their `n`th write, across all of them, cut by `mode`
// once; with `n` null, every write counted in `count.n`.
const cutWrite = (stores, n, mode, count = { n: 0 }) => {
  let seen = 0;

  return Object.fromEntries(Object.entries(stores).map(([name, store]) =>
    [name, !(store?.data instanceof Map) ? store
      : faultyStore(store, () => {
        seen += 1;
        count.n = seen;

        return seen === n ? mode : null;
      })]));
};

// No ledger of the rename left marked as moving.
const unfrozen = async (w, where) => {
  const [old, next] = await Promise.all([getLedger(w.stores, OLD),
    getLedger(w.stores, NEW)]);

  assert.deepEqual([old?.movingTo ?? null, next?.movingFrom ?? null],
    [null, null], `${where}: no ledger frozen`);
};

const drop = (w) => jobsCli(w, "drop", ["rename", keyOf()],
  { when: later(HOUR), envOf: ENV });

test("38. A rename whose tagged new record stands cannot be dropped: " +
  "`jobs drop rename <key>` prints its words and writes nothing, and the " +
  "command they name finishes it. Before that a drop leaves only the " +
  "job's locks.", async (t) => {
  quiet(t);

  const counting = await world(t);
  const count = { n: 0 };
  const seen = { before: 0, past: 0 };

  await asFarm(counting, { stores: cutWrite(counting.stores, null, null,
    count) }).catch(() => null);
  for (let n = 1; n <= count.n; n += 1) {
    for (const mode of ["throw", "lose"]) {
      const where = `cut at write ${n} (${mode})`;
      const w = await world(t);
      const untouched = domain(w.stores);

      await asFarm(w, { stores: cutWrite(w.stores, n, mode) })
        .catch(() => null);

      const record = recordOf(w.stores);

      // Only a cut that leaves the rename live is a window.
      if (!record || record.end) continue;

      const past = Boolean(await getCustomer(w.stores, NEW)
        || Object.entries(record.steps ?? {}).some(([name, mark]) =>
          name !== "record" && (mark?.startedAt || mark?.doneAt)));

      if (past) {
        seen.past += 1;

        const before = snapshot(w.stores);
        const said = await drop(w);

        assert.equal(said.text.trim(), REFUSED, `${where}: refused`);
        assert.equal(snapshot(w.stores), before, `${where}: nothing written`);

        const named = said.text.match(/bin\/nff jobs resume rename (\S+?)\s/);

        assert.ok(named, `${where}: a command named`);
        await jobsCli(w, "resume", ["rename", named[1]],
          { when: later(2 * HOUR), envOf: ENV });
        assert.ok(recordOf(w.stores)?.end, `${where}: finished by it`);
        assert.notEqual(recordOf(w.stores).end.status, "refused",
          `${where}: never refused`);
        assert.deepEqual(await balances(w.stores, NEW), HELD,
          `${where}: the money whole at NEW`);
        assert.deepEqual(await balances(w.stores, OLD), NONE,
          `${where}: none held at OLD`);
        await unfrozen(w, where);
      } else {
        seen.before += 1;
        await drop(w);
        assert.ok(!recordOf(w.stores) || recordOf(w.stores).end,
          `${where}: dropped`);
        await unfrozen(w, where);
        assert.deepEqual(await balances(w.stores, OLD), HELD,
          `${where}: the money whole at OLD`);
        assert.deepEqual(await balances(w.stores, NEW), NONE,
          `${where}: nothing moved to NEW`);
        assert.ok(await getCustomer(w.stores, OLD), `${where}: OLD's account`);
        assert.deepEqual((await ordersFor(w.stores, OLD)).map((o) => o.id),
          [ORDER], `${where}: the order at OLD`);
        assert.equal(await getCustomer(w.stores, NEW), null,
          `${where}: no record at NEW`);
        assert.equal(domain(w.stores), untouched,
          `${where}: nothing but the jobs' own records written`);

        // NEW free to be taken: the same rename asked again runs
        // through, taking over any lock the drop left.
        await asFarm(w, { when: later(2 * HOUR) }).catch(() => null);
        assert.equal(recordOf(w.stores)?.end?.status, "done",
          `${where}: a new rename from OLD to NEW runs`);
        assert.deepEqual(await balances(w.stores, NEW), HELD,
          `${where}: its money moved whole`);
      }
    }
  }
  assert.ok(seen.before > 0 && seen.past > 0, "windows on both sides");
});
