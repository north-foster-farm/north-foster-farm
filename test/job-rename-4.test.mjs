// Criteria tests for phase 3 of #1044, part two: the email change and
// the farm's rename on the job base (docs/resumable-jobs.md, "Email
// change and the farm's rename"), criterion 25, and guards, each named
// for the criterion it holds and the mutant it would catch, for what
// QA's first look found the earlier tests let through. Criteria 2 to 22
// are test/job-rename.test.mjs, -2 and -3, whose headers name the
// seams, and 23, 24 and 26 to 29 are -5. This file's test of criterion
// 24 as it first stood (`drop-record`'s final pass) went on 2026-12-16,
// when the criterion was replaced.
//
// Written from the document, before the change was built, by an agent
// that does not build it. What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { creditKey, getLedger } from "../netlify/functions/lib/credit.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  customerKey, getCustomer, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";
import {
  MINUTE, NEW, NOW, OLD, OTHER, THIRD, accountAt, alertsOf, asFarm,
  askChange, holdsNone, jobsAt, keyOf, later, markedBefore, pathOf,
  realCommands, recordOf, standing, textOf, world,
} from "./job-rename-kit.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";

// Today's words for an address with an account, asked for in Settings.
const ASK_TAKEN = "That email address already exists. For additional " +
  "support, [contact us].";
// The farm's (admin.renameCustomer).
const TAKEN = `${NEW} already has an account. Nothing changed.`;
const movingWords = (email) => `The credit of ${email} is moving to ` +
  "another address. Finish that move first. Nothing changed.";

// The customers, links and orders as they stand.
const stored = (w) => {
  const { customers, auth, orders } = w.stores;

  return snapshot({ customers, auth, orders });
};

// Whether `text` shows `email` masked: a run of its length with some
// characters starred and every other one the address's own.
const maskedIn = (text, email) => [...text.matchAll(/\S*\*\S*/g)]
  .map(([run]) => run)
  .some((run) => run.length === email.length
    && [...run].every((c, i) => c === "*" || c === email[i]));

// The guide of an alert: its "What to do".
const guideOf = (text) => {
  const from = text.indexOf("What to do");

  return from < 0 ? text : text.slice(from, text.indexOf("Open the", from));
};

// A park's alert, held to criterion 25: the job's key and both
// addresses masked, never whole, and only real commands.
const named = (w, reason, emails) => {
  const alerts = alertsOf(w, `job.rename.${reason}`);

  assert.equal(alerts.length, 1, `${reason}: one alert`);

  const text = textOf(alerts[0]);
  const known = realCommands();

  assert.ok(text.includes(keyOf(OLD)), `${reason}: names the job's key`);
  for (const email of [OLD, NEW]) {
    assert.ok(maskedIn(text, email), `${reason}: names ${maskEmail(email)}`);
  }
  holdsNone(text, emails, `${reason}: the alert`);
  for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
    assert.ok(known.has(command), `bin/nff ${command} is in the CLI's table`);
  }

  return guideOf(text);
};

test("25. Each park's alert names the job's key and both addresses " +
  "masked, and its guide's commands need nothing else: `move-refused` " +
  "gives `bin/nff jobs stuck` and `bin/nff jobs resume rename <key>`, and " +
  "`stale-mark` gives `bin/nff customers list` to find the two accounts " +
  "by their masked addresses, `customers merge` only when they are one " +
  "person's, and `bin/nff jobs drop rename <key>`.", async (t) => {
  await t.test("move-refused", async (s) => {
    quiet(s);

    const w = await world(s);

    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
    await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
      async () => {
        await w.stores.customers.set(creditKey(OLD), {
          ...await getLedger(w.stores, OLD), movingTo: OTHER,
          movingSince: NOW.toISOString(),
        });
      }) });

    const guide = named(w, "move-refused", [OLD, NEW, OTHER]);

    assert.match(guide, /bin\/nff jobs stuck/);
    assert.match(guide, /bin\/nff jobs resume rename/);
    assert.doesNotMatch(guide, /customers rename/, "no full address needed");
  });

  await t.test("stale-mark", async (s) => {
    quiet(s);

    const w = await world(s);

    await markedBefore(w, "gone");
    await accountAt(w, OLD, "Alex Newcomer");
    await jobsAt(w, later(20 * MINUTE));

    const guide = named(w, "stale-mark", [OLD, NEW]);

    assert.match(guide, /bin\/nff customers list/);
    assert.match(guide, /bin\/nff customers merge[\s\S]*--apply/);
    assert.match(guide, /bin\/nff jobs drop rename/);
    assert.doesNotMatch(guide, /customers show/, "no full address needed");
  });
});

// Pat's rename to NEW cut once its new record is written: unfinished,
// holding NEW.
const holdingNew = async (w) => {
  await asFarm(w, { stores: cutAt(w.stores, pathOf(), "record", "throw") });
  assert.ok(await getCustomer(w.stores, NEW), "NEW held by Pat's rename");
  assert.ok(await getCustomer(w.stores, OLD), "unfinished");
};

test("13, guard R24. A link for a held address goes only to the account " +
  "whose own unfinished rename holds it.", async (t) => {
  await t.test("another account asking for the held address", async (s) => {
    quiet(s);

    const w = await world(s);
    const sam = await accountAt(w, OTHER);

    await holdingNew(w);

    const sent = w.box.sent.length;
    const asked = await askChange({ ...w, session: sam },
      { when: later(MINUTE) });

    assert.deepEqual([asked.status, asked.body],
      [422, { errors: { email: ASK_TAKEN } }], "refused as taken");
    assert.equal(w.box.sent.length, sent, "no link sent");
  });

  // Criterion 24 (2026-12-16) signs out the session at the closed OLD,
  // so no link goes from it at all. The holding account is reached at
  // NEW, where the session that followed its link now lives.
  await t.test("the holding account asking for a stranger's address",
    async (s) => {
      quiet(s);

      const w = await world(s);

      await accountAt(w, THIRD, "Lee Stranger");
      await holdingNew(w);

      const sent = w.box.sent.length;
      const fromOld = await askChange(w, { to: THIRD, when: later(MINUTE) });

      assert.deepEqual([fromOld.status, fromOld.body],
        [401, { error: "Please sign in." }], "from OLD: signed out");

      const atNew = await createSession(w.stores, NEW, { now: later(MINUTE) });
      const fromNew = await askChange({ ...w, session: atNew },
        { to: THIRD, when: later(2 * MINUTE) });

      assert.deepEqual([fromNew.status, fromNew.body],
        [422, { errors: { email: ASK_TAKEN } }], "from NEW: refused as taken");
      assert.equal(w.box.sent.length, sent, "no link to anyone");
    });
});

test("9, guard R12 and R18. A ledger already frozen is refused by `start` " +
  "with today's words, nothing changed and nothing parked.", async (t) => {
  const cases = {
    "the old ledger frozen toward another address": [OLD, OTHER],
    "the new ledger frozen itself": [NEW, THIRD],
  };

  for (const [what, [email, toward]] of Object.entries(cases)) {
    await t.test(what, async (s) => {
      quiet(s);

      const w = await world(s);

      if (email === NEW) {
        await w.stores.customers.set(creditKey(NEW), {
          ...await getLedger(w.stores, NEW), movingTo: toward,
          movingSince: NOW.toISOString(),
        });
      } else {
        await w.stores.customers.set(creditKey(OLD), {
          ...await getLedger(w.stores, OLD), movingTo: toward,
          movingSince: NOW.toISOString(),
        });
      }

      const before = stored(w);
      const { error } = await asFarm(w);

      assert.equal(error?.message, movingWords(email), "today's words");
      assert.equal(stored(w), before, "nothing changed");
      assert.equal(recordOf(w.stores)?.parked ?? null, null, "not parked");
      assert.equal(alertsOf(w, "job.rename.move-refused").length, 0);
    });
  }
});

test("16, guard R13. A freeze the rename's own job made is never told " +
  "stuck as a bare freeze, however long it stands.", async (t) => {
  quiet(t);

  const w = await world(t);

  // The new ledger refuses every write: the copy never lands.
  w.stores.customers = faultyStore(w.stores.customers, (method, key) =>
    (key === creditKey(NEW) ? "throw" : null));
  await asFarm(w);

  const ledger = await getLedger(w.stores, OLD);

  assert.deepEqual([ledger.movingTo, ledger.movingBy], [NEW, "rename"],
    "frozen by the job");
  await jobsAt(w, later(61 * MINUTE));
  await jobsAt(w, later(125 * MINUTE));
  assert.equal(alertsOf(w, "credit.moving_stuck").length, 0,
    "no bare-freeze alert");
});

test("21, guard R15. A record at the new address equal to the old one " +
  "but for its address, with no rename of its own, is refused by `start` " +
  "with today's words.", async (t) => {
  quiet(t);

  const w = await world(t);
  const pat = await getCustomer(w.stores, OLD);

  await saveCustomer(w.stores, { ...pat, email: NEW });

  const whole = await standing(w, OLD, w.session);
  const there = JSON.stringify(await getCustomer(w.stores, NEW));
  const { error } = await asFarm(w);

  assert.equal(error?.message, TAKEN, "today's words");
  await whole("refused");
  assert.equal(JSON.stringify(await getCustomer(w.stores, NEW)), there,
    "the record at NEW as it was");
});

test("21, guard R16. An account made at the new address between `start` " +
  "and `record` is refused by `record` with today's words, and neither " +
  "account changes.", async (t) => {
  quiet(t);

  const w = await world(t);
  const whole = await standing(w, OLD, w.session);
  const key = customerKey(NEW);
  let reads = 0;
  let theirs = null;
  // Before the second read of NEW's record (start's is the first): a
  // sign-up there.
  const customers = {
    ...w.stores.customers,
    get: async (k, ...rest) => {
      if (k === key && (reads += 1) === 2) {
        theirs = await saveCustomer(w.stores,
          { email: NEW, name: "Lee Stranger", avatar: "hen" });
      }

      return w.stores.customers.get(k, ...rest);
    },
  };
  const { error } = await asFarm(w, { stores: { ...w.stores, customers } });

  assert.ok(theirs, "the sign-up landed between the two reads");
  assert.equal(error?.message, TAKEN, "today's words");
  await whole("refused");
  assert.deepEqual(await getCustomer(w.stores, NEW), theirs,
    "their record as they made it");
});

test("22, guard R23. With only the old record, the jobs run no step: the " +
  "record ends `unstarted` and the account stands as it was.",
async (t) => {
  quiet(t);

  const w = await world(t);
  let cut = false;
  const customers = faultyStore(w.stores.customers, (method, key) => {
    if (cut || key !== customerKey(NEW)) return null;
    cut = true;

    return "throw";
  });

  await asFarm(w, { stores: { ...w.stores, customers } });
  assert.ok(cut, "cut before the record step wrote");

  const before = stored(w);

  await jobsAt(w, later(11 * MINUTE));
  assert.equal(stored(w), before, "no step ran");
  assert.deepEqual([recordOf(w.stores)?.end?.status,
    recordOf(w.stores)?.end?.reason], ["ended", "unstarted"]);
});
