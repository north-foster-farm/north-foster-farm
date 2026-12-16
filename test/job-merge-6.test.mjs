// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4), for the mutants QA's later rounds left alive at
// pull request #1081 (Move the merge onto the job base): the `hosts`
// step and a group it does not change, `resolveLedger` across finished
// moves, the freeze's compare-and-swap against a blocked ledger, a
// finished merge asked again with another target, and `migrate
// stranded-credit`. Each test holds the outcome of the criterion named
// in it. Criteria 1 to 28 are test/job-merge.test.mjs to -5.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs. Seams beyond the document's words
// and those files':
// - The farm's `groups set vff host=<email>` is `setGroupHost`. A group
//   record is the orders store's `group/<key>`.
// - A finished move is followed through the ledgers it moved: an order
//   written after a merge naming the source in `creditFrom` is one
//   whose record a write in flight put back as it was before the
//   merge's `orders` step.
// - A blocked ledger is the shape another move leaves: `movingTo` and
//   `movingSince` for a move from it, `movingFrom` (the other source's
//   hash) for a move into it, and `closeLedger`'s mark for a deletion.
// - `migrate stranded-credit` is lib/migrate.mjs `migrateStrandedCredit`
//   and bin/migrate.mjs `migrateCommand`, as test/job-merge.test.mjs
//   has them. A stranded order is that file's: FROM's order, its
//   ledger moved to INTO by a merge that left `creditFrom` naming FROM.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { migrateCommand } from "../bin/migrate.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  closeLedger, creditKey, deleteLedger, getLedger, grantCredit,
} from "../netlify/functions/lib/credit.mjs";
import { auditLog, refOf } from "../netlify/functions/lib/group-log.mjs";
import { setGroupHost } from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import * as migrate from "../netlify/functions/lib/migrate.mjs";
import {
  getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { interleaved, snapshot } from "./job-kit.mjs";
import {
  BALANCE, BY, DEAD, ENV, FROM, GROUP, INTO, LATER, NOW, PATH,
  WINDOWS, balanceOf, cutShort, endsRecordOf, finish, jobOf, lapse, listen,
  live, lostAt, merge, parsed, place, refund, tombstoned, world,
} from "./job-merge-kit.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "sam.other@example.com";
const GROUP_KEY = `group/${GROUP}`;

const withOther = async () => {
  const w = await world();

  await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });

  return w;
};
// The ledger at `email`, or null: a tombstone is none (base property
// 38).
const ledgerOf = (w, email) => {
  const value = w.stores.customers.data.get(creditKey(email));

  return value === undefined || tombstoned(value) ? null : value;
};

// The orders store counting each write to `key`. -> the count's box
const countWrites = (w, key) => {
  const { orders } = w.stores;
  const box = { n: 0 };
  const counting = (method) => (k, ...rest) => {
    if (k === key) box.n += 1;

    return orders[method](k, ...rest);
  };

  w.stores.orders = { ...orders, ...Object.fromEntries(["set", "create",
    "swap"].map((method) => [method, counting(method)])) };

  return box;
};

describe("QA's later survivors at #1081", () => {
  it("Step 5 (M31, M34). The `hosts` step touches only groups the source"
    + " hosts: a group hosted by another person keeps its host, gets no"
    + " write and no `host.set` line, at every cut", SLOW, async (t) => {
    listen(t);

    for (const win of [{ step: null, name: "uncut" }, ...WINDOWS]) {
      await t.test(win.name, async () => {
        const w = await withOther();

        await setGroupHost(w.stores, GROUP, OTHER, { now: NOW });

        const before = JSON.stringify(w.stores.orders.data.get(GROUP_KEY));
        const writes = countWrites(w, GROUP_KEY);

        if (win.step) {
          await cutShort(w, win);
          await finish(w);
        } else {
          await merge(w);
        }
        assert.equal((await jobOf(w))?.end?.status, "done", "the job ended");
        assert.equal(JSON.stringify(w.stores.orders.data.get(GROUP_KEY)),
          before, "the group as it was, hosted by the other person");
        assert.equal(writes.n, 0, "no write to the group");
        assert.deepEqual((await auditLog(w.stores, GROUP))
          .filter((line) => line.action === "host.set"), [],
        "no `host.set` line");
      });
    }
  });

  it("9 (K2, K3). A refund of an order naming a merged source finds the"
    + " ledger where finished moves took it, through each of them, and"
    + " never follows a move when the named ledger holds the spend", SLOW,
  async (t) => {
    listen(t);

    // An order FROM paid with $10 of credit, the merges run, then its
    // record as it stood before them, put back by a write in flight.
    const strayAfter = async (moves) => {
      const w = await withOther();
      const id = await place(w, { credit: true });
      const stray = await getOrder(w.stores, id);

      for (const [from, into] of moves) {
        await merge(w, { from, into });
        assert.equal((await w.stores.jobs.get(`job/merge/${
          addressHash(from)}`))?.end?.status, "done", "set up: merged");
      }
      await saveOrder(w.stores, stray);
      assert.equal((await getOrder(w.stores, id)).creditFrom, FROM,
        "set up: the order names the source");

      return { w, id };
    };

    for (const [name, moves, last] of [
      ["one merge, FROM into INTO", [[FROM, INTO]], INTO],
      ["a chain, FROM into INTO, then INTO into OTHER",
        [[FROM, INTO], [INTO, OTHER]], OTHER],
    ]) {
      await t.test(name, async () => {
        const { w, id } = await strayAfter(moves);
        const was = await balanceOf(w, last);

        await refund(w, id);
        assert.equal(await balanceOf(w, last), was + BALANCE,
          `the $10 back at ${last}`);
        for (const email of [FROM, INTO, OTHER].filter((e) => e !== last)) {
          assert.equal(ledgerOf(w, email), null, `no ledger made at ${email}`);
        }
      });
    }

    await t.test("a new account at the merged source, its own order:"
      + " refunded to its own ledger, not followed", async () => {
      const w = await withOther();

      await merge(w);
      await saveCustomer(w.stores, { email: FROM, name: "Pat Again" });
      await grantCredit(w.stores, FROM, { amount: BALANCE,
        from: { group: GROUP, round: "2026-10-04", kind: "host" },
        now: NOW });
      w.cookie = `nff_session=${(await createSession(w.stores, FROM,
        { now: NOW })).id}`;

      const id = await place(w, { credit: true });
      const into = JSON.stringify(ledgerOf(w, INTO));

      assert.equal((await getOrder(w.stores, id)).creditFrom, FROM,
        "set up: the new order names FROM");
      await refund(w, id);
      assert.equal(await balanceOf(w, FROM), BALANCE, "back at FROM");
      assert.equal(JSON.stringify(ledgerOf(w, INTO)), into,
        "INTO's ledger untouched");
    });
  });

  it("27 (K5). A ledger another move blocks between `start` and `freeze`"
    + " fails the freeze's compare-and-swap: the merge parks `move-refused`"
    + " and changes neither ledger", SLOW, async (t) => {
    listen(t);

    const MARKS = {
      movingTo: (w, email) => w.stores.customers.set(creditKey(email), {
        ...ledgerOf(w, email) ?? { email, entries: [] }, movingTo: OTHER,
        movingSince: LATER.toISOString() }),
      movingFrom: (w, email) => w.stores.customers.set(creditKey(email), {
        ...ledgerOf(w, email) ?? { email, entries: [] },
        movingFrom: addressHash(OTHER) }),
      closing: (w, email) => closeLedger(w.stores, email, { now: LATER }),
    };

    for (const [mark, block] of Object.entries(MARKS)) {
      for (const email of [FROM, INTO]) {
        await t.test(`${mark} at ${email}`, async () => {
          const w = await withOther();
          let after = null;
          const customers = interleaved(w.stores.customers,
            (_m, key) => [creditKey(FROM), creditKey(INTO)].includes(key),
            async () => {
              await block(w, email);
              after = JSON.stringify([ledgerOf(w, FROM), ledgerOf(w, INTO)]);
            });

          await merge(w, { stores: { ...w.stores, customers } })
            .catch(() => null);
          assert.ok(after, "set up: blocked before the freeze wrote");
          assert.equal((await jobOf(w))?.parked?.reason, "move-refused",
            "parked");
          assert.equal(JSON.stringify([ledgerOf(w, FROM), ledgerOf(w, INTO)]),
            after, "neither ledger changed by the merge");
        });
      }
    }
  });

  it("28 (A2). A finished merge answers `already` only to the same source"
    + " and target: asked again with another target, it gets today's words"
    + " for no source record, nothing changed", SLOW, async (t) => {
    listen(t);

    const ENDS = {
      done: (w) => merge(w),
      "`finished`, its delete's answer lost": async (w) => {
        await merge(w, { stores: lostAt(w.stores, endsRecordOf(FROM)) })
          .catch(() => null);
        await lapse(w, DEAD);
        await runJobs(w.stores, { now: LATER, realNow: LATER, env: ENV,
          mail: w.box.mail });
        assert.equal((await jobOf(w))?.end?.reason, "finished",
          "set up: ended `finished`");
      },
    };

    for (const [name, end] of Object.entries(ENDS)) {
      await t.test(name, async () => {
        const w = await withOther();

        await end(w);
        assert.equal(await getCustomer(w.stores, FROM), null,
          "set up: nothing at the source");

        const before = snapshot(w.stores);
        const answer = await merge(w, { into: OTHER }).then((report) =>
          ({ already: report?.already }), (error) => error.message);

        assert.equal(answer, "No such customer.");
        assert.equal(snapshot(w.stores), before, "nothing changed");
      });
    }
  });
});

// --- `migrate stranded-credit` ---------------------------------------

// test/job-merge.test.mjs's stranded order, "moved". -> { w, id }
const stranded = async () => {
  const w = await withOther();
  const id = await place(w, { credit: true });
  const { entries } = await getLedger(w.stores, FROM);

  await w.stores.customers.set(creditKey(INTO), {
    email: INTO,
    entries: entries.map((e) => ({ ...e, mergedFrom: refOf(FROM),
      mergedId: e.id, mergedAt: LATER.toISOString() })),
  });
  await deleteLedger(w.stores, FROM);

  const order = await getOrder(w.stores, id);

  await saveOrder(w.stores, { ...order,
    customer: { ...order.customer, email: INTO }, creditFrom: FROM });

  return { w, id };
};

const command = async (w, flags) => {
  const out = [];

  await migrateCommand("stranded-credit", [], {
    stores: w.stores, flags, by: BY, now: LATER,
    out: (value) => out.push(String(value)),
  });

  return out;
};
const run = (w, apply) => migrate.migrateStrandedCredit(w.stores,
  { apply, by: BY, now: LATER });
const movingLine = (id) =>
  `MOVING  ${id}: its account is being moved. Left as it is.`;
const readdressed = (lines) => parsed(lines)
  .filter((line) => line.event === "order.readdressed");
const stored = (w) => snapshot({ customers: w.stores.customers,
  orders: w.stores.orders });

describe("`migrate stranded-credit` (QA's G2 to G6)", () => {
  it("22 (G2). An order whose amend's source or target is closed by a live"
    + " merge is never amended: its MOVING line on both runs, the order in"
    + " `moving`", SLOW, async (t) => {
    const lines = listen(t);
    const CLOSED = {
      // The target the order would be amended to, merging into OTHER.
      "the target, INTO": (w) => merge(w, { from: INTO, into: OTHER,
        stores: lostAt(w.stores, (_m, key, value) =>
          key === `job/merge/${addressHash(INTO)}`
          && Boolean(value?.steps?.freeze?.doneAt)) }),
      // The source it names, a new account there merging into OTHER.
      "the source, FROM": async (w) => {
        await saveCustomer(w.stores, { email: FROM, name: "Pat Again" });
        await merge(w, { from: FROM, into: OTHER,
          stores: lostAt(w.stores, (_m, key, value) => key === PATH
            && Boolean(value?.steps?.freeze?.doneAt)) });
      },
    };

    for (const [name, close] of Object.entries(CLOSED)) {
      await t.test(name, async () => {
        const { w, id } = await stranded();

        await close(w).catch(() => null);
        assert.ok([PATH, `job/merge/${addressHash(INTO)}`].some((path) =>
          live(w.stores.jobs.data.get(path))), "set up: a live merge");
        lines.splice(0);

        const before = stored(w);

        for (const apply of [false, true]) {
          const out = await command(w, apply ? { apply: true } : {});

          assert.ok(out.includes(movingLine(id)), JSON.stringify(out));

          const answer = await run(w, apply);

          assert.deepEqual([answer.moving, answer.changes, answer.unresolved],
            [[{ id }], [], []], `apply ${apply}`);
          assert.equal(stored(w), before, `apply ${apply}: unchanged`);
        }
        assert.deepEqual(readdressed(lines), [], "never amended");
      });
    }
  });

  it("10 (G3). The amend rereads the order it changes: a write that lands"
    + " on the order between the migration's read and its own is kept",
  SLOW, async (t) => {
    listen(t);

    const { w, id } = await stranded();
    const orders = interleaved(w.stores.orders, (_m, key) => key
      === `order/${id}`, async () => {
      const order = await getOrder(w.stores, id);

      await w.stores.orders.set(`order/${id}`, { ...order,
        notes: "Left at the side door" });
    });

    await migrate.migrateStrandedCredit({ ...w.stores, orders },
      { apply: true, by: BY, now: LATER });

    const order = await getOrder(w.stores, id);

    assert.deepEqual([order.creditFrom, order.notes],
      [INTO, "Left at the side door"]);
  });

  it("10 (G4). The amend's one line names the order, who ran it, and the"
    + " address before and after, masked", SLOW, async (t) => {
    const lines = listen(t);
    const { w, id } = await stranded();

    await run(w, true);

    const told = readdressed(lines);

    assert.equal(told.length, 1, "one line");

    const [line] = told;

    assert.deepEqual([line.id, line.by], [id, BY]);
    assert.ok(JSON.stringify(line.before).includes(maskEmail(FROM)),
      `before names FROM, masked (${JSON.stringify(line.before)})`);
    assert.ok(JSON.stringify(line.after).includes(maskEmail(INTO)),
      `after names INTO, masked (${JSON.stringify(line.after)})`);
    for (const email of [FROM, INTO]) {
      assert.ok(!JSON.stringify(line).includes(email), "no full address");
    }
  });

  it("10 (G5). The command prints each change's addresses masked", SLOW,
    async (t) => {
      listen(t);

      const { w, id } = await stranded();

      for (const flags of [{}, { apply: true }]) {
        const { w: fresh, id: freshId } = flags.apply ? await stranded()
          : { w, id };
        const out = await command(fresh, flags);

        assert.ok(out.includes(`${freshId}  ${maskEmail(FROM)}  ->  ${
          maskEmail(INTO)}`), JSON.stringify(out));
        for (const email of [FROM, INTO]) {
          assert.ok(out.every((line) => !line.includes(email)),
            `no full address (${JSON.stringify(out)})`);
        }
      }
    });

  it("10 (G6). Without --apply the command writes nothing and logs no"
    + " amend", SLOW, async (t) => {
    const lines = listen(t);
    const { w, id } = await stranded();
    const before = snapshot(w.stores);
    const out = await command(w, {});

    assert.equal(snapshot(w.stores), before, "nothing written");
    assert.deepEqual(readdressed(lines), [], "no line");
    assert.equal((await getOrder(w.stores, id)).creditFrom, FROM);
    assert.equal(out.at(-1), "1 order(s) would change. Run again with"
      + " --apply to change them.");
  });
});
