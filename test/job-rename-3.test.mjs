// Criteria tests for phase 3 of #1044, round 2: the email change and the
// farm's rename on the job base (docs/resumable-jobs.md, "Email change
// and the farm's rename", "A stale mark", "A record cut before it
// began"), criteria 20 to 22, with the base's property for criterion 22
// on the toy job. Criteria 2 to 19 are test/job-rename.test.mjs and
// test/job-rename-2.test.mjs, whose headers name the seams. This file's
// test of criterion 23 as it first stood (a session or link made after
// `auth` moved to the new address) went on 2026-12-16, when the
// criterion was replaced: test/job-rename-5.test.mjs holds 23 now.
//
// Written from the document, before the change was built, by an agent
// that does not build it. What each test expects is the contract. The
// seams, beyond the document's words and those files':
// - "Resend and Square never asked" is the rename's `resend` and
//   `square` steps never marked done on its record (kit `outsideRan`).
// - A park's or the stale mark's alert is "Site alert:
//   job.rename.stale-mark" to DEV_NOTIFICATIONS_EMAIL, through the jobs
//   run's `mail`.
// - The base's end for a record `recall` answers `{ end: reason }` is
//   that of `End(reason)`: `end.status` "ended", `end.reason` reason.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  customerKey, getCustomer, ordersFor,
} from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";
import {
  HELD, HOUR, MINUTE, NEW, OLD, ORDER, OTHER, SAM_HELD, THIRD, accountAt,
  alertsOf, asFarm, askChange, balances, follow, holdsNone, jobsAt, later,
  markedBefore, moved, outsideRan, realCommands, recordOf, sessionAt,
  standing, textOf, tokenTo, world,
} from "./job-rename-kit.mjs";
import { beforeWrite, counted, cutWrite } from "./job-steps.mjs";
import {
  HOUR as TOY_HOUR, at as toyAt, endOf, recordOf as toyRecordOf, run,
  sweepOf, toyJob, world as toyWorld,
} from "./job-toy.mjs";
import { capture } from "./merge-rerun-setup.mjs";

const STALE = "job.rename.stale-mark";
// Today's words for an address taken (admin.renameCustomer).
const TAKEN = `${NEW} already has an account. Nothing changed.`;
// A record's end mark as [status, reason], or null.
const endedAs = (record) => (record?.end
  ? [record.end.status, record.end.reason] : null);
const siteAlerts = (w) => w.box.sent
  .filter((m) => String(m.subject).startsWith("Site alert:"));

// The customers, links and orders as they stand, but for the record at
// NEW: what the stale mark's handling may not touch.
const allBut = (w) => {
  const skip = customerKey(NEW);
  const { customers, auth, orders } = w.stores;

  return snapshot({
    customers: { data: new Map([...customers.data]
      .filter(([key]) => key !== skip)) },
    auth, orders,
  });
};

// A stale mark's alert, held to its guide.
const guided = (w, where) => {
  const alerts = alertsOf(w, STALE);

  assert.equal(alerts.length, 1, `${where}: the farm told once`);

  const text = textOf(alerts[0]);
  const known = realCommands();

  assert.match(text,
    /A rename cut short before the base left its new account marked/);
  assert.match(text, /bin\/nff customers list/);
  assert.match(text, /bin\/nff customers merge[\s\S]*--apply/);
  assert.match(text, /bin\/nff jobs drop rename/);
  for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
    assert.ok(known.has(command), `bin/nff ${command} is real`);
  }
  holdsNone(text, [OLD, NEW], `${where}: the alert`);
};

test("20. A `renamedFrom` mark is adopted only when the record at the old " +
  "address equals the marked copy but for its address, consent log and " +
  "mark. A record there that differs is never moved: the job clears the " +
  "mark, parks `stale-mark` with nothing else written, and the farm is " +
  "told once. A mark whose old record is gone is cleared by the jobs with " +
  "one `rename.mark_cleared` alert, and Resend and Square are never asked " +
  "to move the old address.", async (t) => {
  await t.test("a stranger's account at the old address", async (s) => {
    quiet(s);

    const w = await world(s);

    await markedBefore(w, "gone");

    const theirs = await accountAt(w, OLD, "Alex Newcomer");
    const marked = await getCustomer(w.stores, NEW);
    const before = allBut(w);

    await jobsAt(w, later(20 * MINUTE));
    await jobsAt(w, later(40 * MINUTE));

    const { renamedFrom, ...unmarked } = marked;

    assert.ok(renamedFrom, "it was marked");
    assert.equal(allBut(w), before, "nothing else written: the stranger's " +
      "record, session, help message, cart and ledger byte for byte");
    assert.deepEqual(await getCustomer(w.stores, NEW), unmarked,
      "the mark cleared, nothing else of the record changed");
    assert.equal(recordOf(w.stores)?.parked?.reason, "stale-mark",
      "parked stale-mark");
    guided(w, "a stranger");
    assert.equal(outsideRan(w), false, "Resend and Square never asked");

    const opened = await sessionAt(w.stores, theirs.id);

    assert.equal(opened?.email, OLD, "the stranger's session their own");
    assert.equal(opened.customer.name, "Alex Newcomer");
    assert.deepEqual(await balances(w.stores, OLD), SAM_HELD,
      "and their ledger");
  });

  await t.test("no record at the old address", async (s) => {
    quiet(s);

    const w = await world(s);

    await markedBefore(w, "gone");

    const { renamedFrom, ...unmarked } = await getCustomer(w.stores, NEW);
    const before = allBut(w);

    assert.ok(renamedFrom, "it was marked");
    await jobsAt(w, later(20 * MINUTE));
    await jobsAt(w, later(40 * MINUTE));
    assert.deepEqual(await getCustomer(w.stores, NEW), unmarked,
      "the mark cleared by the jobs");
    assert.equal(allBut(w), before, "nothing else written");
    assert.equal(await getCustomer(w.stores, OLD), null, "none made at OLD");
    // Criterion 20 as amended (2026-12-16): no job, no key, and its own
    // alert, not the park's. Its guide is held in -6.
    assert.equal(alertsOf(w, "rename.mark_cleared").length, 1,
      "the farm told once");
    assert.equal(alertsOf(w, STALE).length, 0, "not the park's alert");
    holdsNone(textOf(alertsOf(w, "rename.mark_cleared")[0]), [OLD, NEW],
      "the alert");
    assert.equal(outsideRan(w), false, "Resend and Square never asked");
  });

  await t.test("the old record matching the marked copy", async (s) => {
    quiet(s);

    const w = await world(s);

    await markedBefore(w, "same");
    await jobsAt(w, later(15 * MINUTE));
    await moved(w, "adopted", { notices: 0 });
    assert.equal(alertsOf(w, STALE).length, 0, "no stale-mark alert");
  });
});

// Pat at OLD and Sam at OTHER, each as it stands.
const pair = async (t) => {
  const w = await world(t);
  const sam = await accountAt(w, OTHER);

  return {
    w,
    samOrders: (await ordersFor(w.stores, OTHER)).map((o) => o.id),
    whole: {
      pat: await standing(w, OLD, w.session),
      sam: await standing(w, OTHER, sam),
    },
  };
};

const FROM = { pat: OLD, sam: OTHER };
const renameOf = (c, who, over = {}) =>
  asFarm(c.w, { from: FROM[who], to: NEW, ...over });

// Exactly one renamed into NEW, the other whole at its own address and,
// where its run answered, refused with today's words.
const oneWon = async (c, where, answers) => {
  const { stores } = c.w;
  const there = await getCustomer(stores, NEW);

  assert.ok(there, `${where}: one renamed`);

  const winner = there.avatar === "chick" ? "pat" : "sam";
  const loser = winner === "pat" ? "sam" : "pat";

  if (winner === "pat") {
    await moved(c.w, `${where}: Pat`);
  } else {
    assert.equal(await getCustomer(stores, OTHER), null, `${where}: moved`);
    assert.deepEqual(await balances(stores, NEW), SAM_HELD, where);
    assert.deepEqual((await ordersFor(stores, NEW)).map((o) => o.id),
      c.samOrders, `${where}: Sam's orders only`);
  }
  await c.whole[loser](`${where}: ${loser}`);
  if (loser in answers) {
    assert.equal(answers[loser].error?.message, TAKEN,
      `${where}: ${loser} refused with today's words`);
  }
};

// How many writes `who`'s rename makes, run whole.
const writesOf = async (who) => {
  const c = await pair(null);
  const { stores, count } = counted(c.w.stores);

  await renameOf(c, who, { stores });

  return count.n;
};

test("21. Two renames of different accounts into one new address, run at " +
  "once and cut at every write, end with exactly one renamed and the " +
  "other refused with today's words for an address taken, its record, " +
  "ledger, orders and sessions whole at its own address.", async (t) => {
  quiet(t);

  for (const [first, second] of [["pat", "sam"], ["sam", "pat"]]) {
    const writes = await writesOf(first);

    assert.ok(writes > 1, "the rename writes");
    for (let n = 1; n <= writes; n += 1) {
      const c = await pair(t);
      const answers = {};

      answers[first] = await renameOf(c, first, {
        stores: beforeWrite(c.w.stores, n, async () => {
          answers[second] = await renameOf(c, second);
        }),
      });
      assert.ok(second in answers, `${second} ran at ${first}'s write ${n}`);
      await jobsAt(c.w, later(HOUR));
      await oneWon(c, `${second} at ${first}'s write ${n}`, answers);

      const d = await pair(t);
      const whole = {};

      await renameOf(d, first, { stores: cutWrite(d.w.stores, n, "throw") });
      whole[second] = await renameOf(d, second);
      await jobsAt(d.w, later(HOUR));
      await oneWon(d, `${first} cut at write ${n}, then ${second}`, whole);
    }
  }
});

// The customer's change cut at its first write to the new address's
// record: the job's record written, nothing moved.
const cutBeforeRecord = async (w) => {
  let cut = false;
  const customers = faultyStore(w.stores.customers, (method, key) => {
    if (cut || key !== customerKey(NEW)) return null;
    cut = true;

    return "throw";
  });

  assert.equal((await askChange(w)).status, 200, "the link goes");
  await follow(w, { stores: { ...w.stores, customers } });
  assert.ok(cut, "cut at the record step");
  assert.ok(recordOf(w.stores), "the job's record written");
  assert.equal(await getCustomer(w.stores, NEW), null, "nothing moved");
};

test("22. A rename record cut before its `record` step wrote anything, so " +
  "with nothing moved, is ended `unstarted` by the first jobs run after " +
  "its last write is 10 minutes old (`PAGE_GRACE`), and no alert of any " +
  "kind, `job.rename.stuck` included, is sent for it before, at or after " +
  "that end. A later rename of the account to any address then runs as a " +
  "first one does. Before then, the same change asked again carries the " +
  "record on, and a change to another address is answered with today's " +
  "`change-failed` words.", async (t) => {
  await t.test("the same change asked again, within the 10 minutes",
    async (s) => {
      quiet(s);

      const w = await world(s);

      await cutBeforeRecord(w);

      const asked = await askChange(w, { when: later(MINUTE) });

      assert.equal(asked.status, 200, "the new link goes");
      assert.deepEqual(asked.body, { ok: true, email: NEW });
      assert.equal((await follow(w, { when: later(2 * MINUTE) })).body?.ok,
        true, "and carries the record on");
      await moved(w, "carried on", { notices: 1 });
    });

  await t.test("a change to another address, within the 10 minutes",
    async (s) => {
      quiet(s);

      const w = await world(s);
      const whole = await standing(w, OLD, w.session);

      await cutBeforeRecord(w);
      assert.equal((await askChange(w, { to: THIRD, when: later(MINUTE) }))
        .status, 200, "the link goes");

      const answer = await follow(w, {
        when: later(2 * MINUTE), token: tokenTo(w, THIRD),
      });

      assert.deepEqual(answer.body, { ok: false, reason: "change-failed" },
        "today's change-failed words");
      await whole("refused");
      assert.equal(await getCustomer(w.stores, THIRD), null);
    });

  await t.test("ended by the jobs after 10 minutes, then a rename to " +
    "another address", async (s) => {
    quiet(s);

    const w = await world(s);

    await cutBeforeRecord(w);
    assert.deepEqual(siteAlerts(w), [], "no alert at the cut");
    await jobsAt(w, later(9 * MINUTE));
    assert.equal(recordOf(w.stores)?.end ?? null, null,
      "not ended before 10 minutes");
    assert.deepEqual(siteAlerts(w), [], "no alert before the end");
    await jobsAt(w, later(11 * MINUTE));
    assert.deepEqual(endedAs(recordOf(w.stores)), ["ended", "unstarted"],
      "ended unstarted");
    assert.deepEqual(siteAlerts(w), [], "no alert at the end");
    // Past the base's hour for telling a job stuck.
    await jobsAt(w, later(2 * HOUR));
    assert.deepEqual(siteAlerts(w), [], "none after it, stuck included");

    const { error } = await asFarm(w, {
      to: THIRD, when: later(2 * HOUR + MINUTE),
    });

    assert.equal(error, undefined, "a later rename runs");
    assert.equal((await getCustomer(w.stores, THIRD))?.avatar, "chick");
    assert.deepEqual(await balances(w.stores, THIRD), HELD);
    assert.deepEqual((await ordersFor(w.stores, THIRD)).map((o) => o.id),
      [ORDER]);
    assert.equal(await getCustomer(w.stores, OLD), null, "none at OLD");
    assert.equal(recordOf(w.stores)?.end?.status, "done", "as a first one");
  });
});

test("22, the base. `recall` may answer `{ end: reason }` for a record no " +
  "step has written for, and the sweep then writes that end under its " +
  "claim, with no alert.", async (t) => {
  const lines = capture(t);
  const w = await toyWorld();
  const job = await toyJob({
    name: "toy-unstarted", recall: async () => ({ end: "unstarted" }),
  });

  w.hooks["before:hold"] = () => {
    throw new Error("the store is down");
  };
  await run(w, job).catch(() => null);
  assert.equal(endOf(w, undefined, "toy-unstarted"), null, "cut short");
  delete w.hooks["before:hold"];

  const ran = { ...w.ran };

  await sweepOf(w, [job])(toyAt(2 * TOY_HOUR));
  assert.deepEqual(endedAs(toyRecordOf(w, undefined, "toy-unstarted")),
    ["ended", "unstarted"], "ended as End(reason) ends it");
  assert.deepEqual(w.ran, ran, "no step run");
  assert.deepEqual(w.box.sent.filter((m) => /alert/i
    .test(String(m.subject))), [], "no alert mailed");
  assert.deepEqual(lines.filter((l) => l.includes("\"event\":\"alert\"")),
    [], "and none logged");
});
