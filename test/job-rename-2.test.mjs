// Criteria tests for phase 3 of #1044, the email change and the farm's
// rename on the job base (docs/resumable-jobs.md, "Email change and the
// farm's rename"), criteria 10 to 19, with the rows of "Records already
// written" for a `renamedFrom` record and a freeze with no job record
// (criteria 15 and 16). Criteria 2 to 9 are test/job-rename.test.mjs,
// whose header names the seams.
//
// Written from the document, before the job was built, by an agent that
// does not build it. What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  creditKey, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { refOf } from "../netlify/functions/lib/group-log.mjs";
import {
  customerKey, deleteByEmail, getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import { faultyStore, snapshot, watched } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, MINUTE, NEW, NOW, OLD, ORDER, OTHER, alertsOf, asFarm,
  askChange, change, follow, holdsNone, jobsAt, later, lettersTo, moved,
  pathOf, recordOf, textOf, tombstoneAt, unreachable, world,
} from "./job-rename-kit.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";
import { FINAL } from "./job-deletion-kit.mjs";
import { followedTo } from "./job-deletion-moves.mjs";
import { landedMove, movedBeforeBase } from "./ledger-move.mjs";

// `store` with its first write that `pick(key)` picks refused, once.
const failingOnce = (store, pick) => {
  let failed = false;

  return faultyStore(store, (method, key) => {
    if (failed || !pick(key)) return null;
    failed = true;

    return "throw";
  });
};

test("10. A failed copy leaves the old ledger frozen and the rerun copies " +
  "and deletes it.", async (t) => {
  quiet(t);

  const w = await world(t);

  await asFarm(w, { stores: { ...w.stores, customers: failingOnce(
    w.stores.customers, (key) => key === creditKey(NEW)) } });
  assert.equal((await getLedger(w.stores, OLD)).movingTo, NEW,
    "the old ledger stays frozen");

  const { error } = await asFarm(w, { when: later(5 * MINUTE) });

  assert.equal(error, undefined, "the rerun goes");
  await moved(w, "rerun", { notices: 0 });
});

test("11. An empty ledger writes one `credit-moved/` mark, and a rerun " +
  "writes no second one.", async (t) => {
  quiet(t);

  const w = await world(t, { empty: true });
  const seen = watched(w.stores.customers);
  let armed = false;
  let cut = false;
  // The write after the mark refused, once: the run stops there.
  const customers = faultyStore(seen, (method, key) => {
    if (armed && !cut) {
      cut = true;

      return "throw";
    }
    if (key.startsWith("credit-moved/")) armed = true;

    return null;
  });

  await asFarm(w, { stores: { ...w.stores, customers } });
  assert.ok(cut, "stopped after the mark");
  await asFarm(w, { when: later(5 * MINUTE), stores: {
    ...w.stores, customers: seen,
  } });
  await moved(w, "rerun", { notices: 0 });
  assert.equal(seen.writes.filter((x) => x.key.startsWith("credit-moved/"))
    .length, 1, "one mark");
});

test("12. Resend or Square failing leaves the rename `done` with " +
  "`\"not reached\"` in the report, as today.", async (t) => {
  quiet(t);

  const w = await world(t);
  const { value, error } = await asFarm(w, { services: unreachable });

  assert.equal(error, undefined, "renamed");
  assert.match(String(value.resend), /^not reached/);
  assert.match(String(value.square), /^not reached/);
  await moved(w, "renamed", { notices: 0 });

  assert.equal(recordOf(w.stores)?.end?.status, "done", "the job done");
});

// Criterion 24 (2026-12-16) closes the old address once the new record
// stands, so a new link can go only before then. Once closed, the
// session at OLD is answered as signed out and the jobs finish it.
test("13. A new link asked for while a rename of the account is " +
  "unfinished goes, and following it finishes that rename.", async (t) => {
  await t.test("cut before the new record stands: the link goes",
    async (s) => {
      quiet(s);

      const w = await world(s);

      assert.equal((await askChange(w)).status, 200);
      await follow(w, { stores: { ...w.stores, customers: failingOnce(
        w.stores.customers, (key) => key === customerKey(NEW)) } });
      assert.ok(await getCustomer(w.stores, OLD), "cut short");
      assert.equal(await getCustomer(w.stores, NEW), null, "OLD still open");

      const asked = await askChange(w, { when: later(MINUTE) });

      assert.equal(asked.status, 200, "the new link goes");
      assert.deepEqual(asked.body, { ok: true, email: NEW });
      assert.equal((await follow(w, { when: later(2 * MINUTE) })).body?.ok,
        true, "following it finishes");
      await moved(w, "finished", { notices: 1 });
    });

  await t.test("cut once OLD is closed: signed out, the jobs finish it",
    async (s) => {
      quiet(s);

      const w = await world(s);

      assert.equal((await askChange(w)).status, 200);
      await follow(w, { stores: cutAt(w.stores, pathOf(), "record",
        "throw") });
      assert.ok(await getCustomer(w.stores, OLD), "cut short");

      const sent = w.box.sent.length;
      const asked = await askChange(w, { when: later(MINUTE) });

      assert.deepEqual([asked.status, asked.body],
        [401, { error: "Please sign in." }], "the session signed out");
      assert.equal(w.box.sent.length, sent, "no link sent");
      await jobsAt(w, later(15 * MINUTE));
      await moved(w, "finished by the jobs", { notices: 1 });
    });
});

test("14. A rename finished is answered `already` on a rerun, with " +
  "nothing written.", async (t) => {
  quiet(t);

  const w = await world(t);

  assert.equal((await asFarm(w)).error, undefined, "renamed");

  const { jobs, ...domain } = w.stores;
  const before = snapshot(domain);
  const again = await asFarm(w, { when: later(5 * MINUTE) });

  assert.equal(again.error, undefined, "the rerun answers");
  assert.match(JSON.stringify(again.value), /already/, "already");
  assert.equal(snapshot(domain), before, "nothing written");
  assert.ok(jobs, "the jobs store holds the base's own record");
});

// A rename cut short under today's order before the base: the ledger and
// the order moved, the new record written marked `renamedFrom`, the old
// record and everything else still at OLD.
const renamedBefore = async (t) => {
  const w = await world(t);
  const order = await getOrder(w.stores, ORDER);

  await movedBeforeBase(w.stores, OLD, NEW, { now: NOW });
  // Before the base, the move deleted the old ledger: nothing stands
  // there for the adopted rename to end.
  w.ledgerGone = true;
  await saveOrder(w.stores, {
    ...order, customer: { ...order.customer, email: NEW }, creditFrom: NEW,
  }, NOW);
  await deleteByEmail(w.stores, OLD, ORDER);
  await saveCustomer(w.stores, {
    ...await getCustomer(w.stores, OLD), email: NEW,
    renamedFrom: refOf(OLD),
  });

  return w;
};

test("15. A record marked `renamedFrom` is adopted: the rerun or the jobs " +
  "finish it, and no record keeps the mark.", async (t) => {
  await t.test("the farm's rerun", async (s) => {
    quiet(s);

    const w = await renamedBefore(s);

    assert.equal((await asFarm(w)).error, undefined, "finished");
    await moved(w, "the rerun");
  });

  await t.test("the jobs", async (s) => {
    quiet(s);

    const w = await renamedBefore(s);

    await jobsAt(w, later(15 * MINUTE));
    await moved(w, "the jobs");
  });
});

test("16. A freeze with no job record (`movingTo`, no `movingBy`) is still " +
  "told stuck once by `tellStuckMoves`, whose mark goes once the ledger is " +
  "no longer frozen.", async (t) => {
  quiet(t);

  const w = await world(t);
  const mark = `health/credit.moving/${addressHash(OLD)}`;

  // A move cut short after its freeze, before the base.
  await w.stores.customers.set(creditKey(OLD), {
    ...await getLedger(w.stores, OLD), movingTo: NEW,
    movingSince: NOW.toISOString(),
  });
  await jobsAt(w, later(61 * MINUTE));
  await jobsAt(w, later(65 * MINUTE));
  assert.equal(alertsOf(w, "credit.moving_stuck").length, 1, "told once");
  assert.ok(await w.stores.jobs.get(mark), "its mark kept");

  // The farm finishes the move: the freeze ends.
  assert.equal((await asFarm(w, { when: later(70 * MINUTE) })).error,
    undefined, "the farm's rerun finishes it");
  await jobsAt(w, later(80 * MINUTE));
  assert.equal(await w.stores.jobs.get(mark), null, "the mark goes");
  assert.equal(alertsOf(w, "credit.moving_stuck").length, 1,
    "and no second alert");
});

// A rename cut short once it froze the ledger at OLD toward NEW.
const frozenInto = async (t) => {
  const w = await world(t);

  // "throw": the base takes a lost answer on its record as made.
  await asFarm(w, { stores: cutAt(w.stores, pathOf(), "freeze", "throw") });
  assert.equal((await getLedger(w.stores, OLD)).movingTo, NEW, "frozen");

  return w;
};

test("17. `landMoves` finishes a move frozen into or out of an address " +
  "through the move's own job.", async (t) => {
  await t.test("a deletion of the address it is frozen into", async (s) => {
    quiet(s);

    const w = await frozenInto(s);

    await forgetCustomer(w.stores, NEW, {
      apply: true, env: ENV, now: later(MINUTE), mail: w.box.mail,
    }).catch(() => null);
    assert.equal(recordOf(w.stores)?.end?.status, "done",
      "the rename finished through its own job");
    assert.equal(await getCustomer(w.stores, OLD), null, "no record at OLD");
    tombstoneAt(w.stores.customers, creditKey(OLD), "rename",
      "the ledger at OLD");
  });

  await t.test("the farm's deletion of the address it is frozen out of: " +
    "the move landed through its own job first, then the deletion",
  async (s) => {
    quiet(s);

    const w = await frozenInto(s);
    const said = await forgetCustomer(w.stores, OLD, {
      apply: true, by: "farmhand", env: ENV, now: later(MINUTE),
      mail: w.box.mail,
    }).catch((error) => ({ error }));

    const followed = () => w.stores.jobs.data
      .get(`job/deletion/${addressHash(NEW)}`)?.end;

    // The deletion's criterion 23: never refused, its `land` step
    // finishing the rename first. Its answer is the followed
    // deletion's (its criterion 29): done when that finished in the
    // same request, otherwise James's final message.
    if (followed()?.status === "done") {
      assert.equal(said?.ok, true, "the deletion goes");
    } else {
      assert.equal(said?.message, FINAL, "the final message");
    }
    assert.equal(recordOf(w.stores)?.end?.status, "done",
      "the rename finished through its own job");
    for (const minutes of [60, 120, 240]) {
      if (followed()) break;
      await jobsAt(w, later(minutes * MINUTE));
    }
    // The account taken away: the deletion followed it to NEW and deleted
    // it there (the deletion's criterion 29).
    await followedTo(w, "after the deletion of OLD", { from: OLD, to: NEW,
      by: "farm", amount: HELD.giftCard });
  });
});

test("18. No record, log line or alert of the job holds an address.",
  async (t) => {
    const lines = logsOf(t);
    const w = await world(t);
    const values = [OLD, NEW, OTHER];

    w.stores.jobs = watched(w.stores.jobs);
    // Parked, the other move finished, and the farm's rerun.
    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
    await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
      async () => {
        await w.stores.customers.set(creditKey(OLD), {
          ...await getLedger(w.stores, OLD), movingTo: OTHER,
          movingSince: NOW.toISOString(),
        });
      }) });
    await landedMove(w.stores, OLD, OTHER, { now: later(HOUR) });
    await asFarm(w, { resume: true, when: later(HOUR + MINUTE) });

    // And a customer's change, notice and all.
    const c = await world(t);

    c.stores.jobs = watched(c.stores.jobs);
    await change(c, { when: later(2 * HOUR) });

    const writes = [w, c].flatMap((x) => x.stores.jobs.writes
      .filter((r) => r.key === pathOf()));
    const alerts = w.box.sent.filter((m) => /^Site alert: job\.rename\./
      .test(String(m.subject)));

    assert.ok(writes.length > 0, "the job's record was written");
    assert.ok(alerts.length > 0, "and its park alerted");
    assert.ok(lettersTo(c, OLD) > 0, "and its notice sent");
    holdsNone(JSON.stringify(writes), values, "the job's record");
    holdsNone(lines.join("\n"), values, "the log");
    holdsNone(alerts.map(textOf).join("\n"), values, "the alerts");
  });

test("19. After a rename has finished, a new account at the old address " +
  "is never renamed into the account it went to: a rerun is refused with " +
  "today's words for an account at the new address, and both accounts " +
  "are left as they were.", async (t) => {
  quiet(t);

  const w = await world(t);

  assert.equal((await asFarm(w)).error, undefined, "renamed");
  // The old address signs up again.
  await saveCustomer(w.stores, { email: OLD, name: "Someone else" });

  const { jobs, ...domain } = w.stores;
  const before = snapshot(domain);
  const again = await asFarm(w, { when: later(5 * MINUTE) });

  assert.equal(again.error?.message,
    `${NEW} already has an account. Nothing changed.`, "refused");
  assert.equal(snapshot(domain), before, "both accounts as they were");
  assert.equal((await getCustomer(w.stores, NEW)).avatar, "chick");
  assert.equal((await getCustomer(w.stores, OLD)).name, "Someone else");
  assert.ok(jobs, "the jobs store holds the base's own record");
});
