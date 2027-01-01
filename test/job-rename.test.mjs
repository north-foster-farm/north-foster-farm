// Criteria tests for phase 3 of #1044 (Credit ledger: refund retries and
// cut-short moves after the gift card kind): the email change and the
// farm's rename on the base for resumable jobs (docs/resumable-jobs.md,
// "Email change and the farm's rename", "Phase 3's criteria"),
// criteria 2 to 9. Criteria 10 to 19 are test/job-rename-2.test.mjs.
// Criterion 1 is the landed rename and email-change tests themselves.
// One test per criterion, named for it.
//
// Written from the document, before the job was built, by an agent that
// does not build it. What each test expects is the contract. The world
// is test/job-rename-kit.mjs. The seams, beyond the document's words:
// - The job is the entry of lib/jobs.mjs `JOBS` named "rename", its
//   record `job/rename/<addressHash(from)>` in the jobs store, and a run
//   of it takes the input `{ from, to, notify }` and runJob's options.
// - renameCustomer keeps its signature and report, and takes `runner:
//   "cli"` from the farm's command, `resume: true` from its `--resume`
//   and `mail` for the alert a park raises. A rerun that meets a live
//   claim throws BUSY, the document's words.
// - The farm's alert for a park is "Site alert: job.rename.<reason>" to
//   DEV_NOTIFICATIONS_EMAIL, through the run's `mail`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { mergeCustomer } from "../netlify/functions/lib/admin.mjs";
import {
  creditKey, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { runJob } from "../netlify/functions/lib/job-base.mjs";
import {
  getCustomer, saveCheckout, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { everyCut, interleaved, snapshot, watched } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, MINUTE, NEW, NOW, OLD, OTHER, addressed, alertsOf,
  asFarm, askChange, balances, change, follow, jobsAt, later, lettersTo,
  moved, pathOf, realCommands, recordOf, renameJob, textOf, world,
} from "./job-rename-kit.mjs";
import { cutAt, stepsDone, takenOverAt } from "./job-steps.mjs";
import { gate } from "./job-toy.mjs";
import { followedTo } from "./job-deletion-moves.mjs";
import { landedMove } from "./ledger-move.mjs";

const NONE = { credit: 0, giftCard: 0 };

test("2. Each endpoint answer of the change (`POST /api/account/email`, " +
  "`POST /api/auth/verify`) is today's, status and body.", async (t) => {
  const taken = "That email address already exists. For additional " +
    "support, [contact us].";
  const asks = {
    "an address with an account": [OTHER, 422, { errors: { email: taken } }],
    "the same address": [OLD, 422,
      { errors: { email: "That's already your email address." } }],
    "no address": ["nope", 422,
      { errors: { email: "Please enter a valid email address." } }],
    "a new address": [NEW, 200, { ok: true, email: NEW }],
  };

  for (const [what, [to, status, body]] of Object.entries(asks)) {
    await t.test(`asked: ${what}`, async (s) => {
      quiet(s);

      const w = await world(s);

      await saveCustomer(w.stores, { email: OTHER, name: "Sam" });

      const asked = await askChange(w, { to });

      assert.equal(asked.status, status);
      assert.deepEqual(asked.body, body);
    });
  }

  const follows = {
    "followed": [null, { ok: true, next: "/account/?email=changed#settings" },
      true],
    "followed again": ["again", { ok: false, reason: "unknown" }, false],
    "the new address taken since": ["taken",
      { ok: false, reason: "change-taken" }, false],
    "a Venmo payment under way": ["venmo",
      { ok: false, reason: "change-failed" }, false],
  };

  for (const [what, [then, body, cookie]] of Object.entries(follows)) {
    await t.test(`followed: ${what}`, async (s) => {
      quiet(s);

      const w = await world(s);

      assert.equal((await askChange(w)).status, 200);
      if (then === "again") await follow(w);
      if (then === "taken") {
        await saveCustomer(w.stores, { email: NEW, name: "Someone" });
      }
      if (then === "venmo") {
        await saveCheckout(w.stores, {
          key: "attempt-1", paypalOrderId: "PAYPAL_ORDER_1",
          order: { customer: { email: OLD } },
        });
      }

      const answer = await follow(w);

      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, body);
      assert.equal(Boolean(answer.cookie), cookie, "signed in only once moved");
    });
  }
});

test("3. A customer's change moves the record, the ledger, every order " +
  "and its `creditFrom`, the help messages, links, limit and cart to the " +
  "new address, ends the old sessions, emails the old address once, and " +
  "ends the job `done`.", async (t) => {
  quiet(t);

  const w = await world(t);

  assert.equal((await change(w)).body?.ok, true, "changed");
  await moved(w, "changed", { notices: 1 });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the job done");
});

test("4. A farm rename does the same and emails no one, and the jobs " +
  "finishing it email no one.", async (t) => {
  await t.test("the farm's rename", async (s) => {
    quiet(s);

    const w = await world(s);
    const { error } = await asFarm(w);

    assert.equal(error, undefined, "renamed");
    await moved(w, "renamed", { notices: 0 });
    assert.equal(lettersTo(w, NEW), 0, "no one emailed");
    assert.equal(recordOf(w.stores)?.end?.status, "done", "the job done");
  });

  await t.test("finished by the jobs", async (s) => {
    quiet(s);

    const w = await world(s);

    await asFarm(w, { stores: cutAt(w.stores, pathOf(), "orders", "throw") });
    assert.ok(await getLedger(w.stores, NEW).then((l) => l.entries.length),
      "cut short after the ledger moved");
    await jobsAt(w, later(15 * MINUTE));
    await moved(w, "finished by the jobs", { notices: 0 });
    assert.equal(lettersTo(w, NEW), 0, "no one emailed");
    assert.equal(recordOf(w.stores)?.end?.status, "done", "the job done");
  });
});

// Who runs a rename: the customer's link, the farm's command, the jobs.
const RUNS = {
  customer: { runner: "request", notify: true, by: "customer" },
  farm: { runner: "cli", notify: false, by: "farmhand" },
  jobs: { runner: "jobs", notify: true, by: "jobs" },
};

const optionsOf = (w, who, when) => ({
  clock: () => when, now: () => when, env: ENV, mail: w.box.mail,
  runner: RUNS[who].runner, by: RUNS[who].by,
});

const fresh = async (who = "customer", t = null) => {
  const w = await world(t);

  return { ...w, input: { from: OLD, to: NEW, notify: RUNS[who].notify },
    options: optionsOf(w, who, NOW) };
};

// Runs `who` `minutes` after NOW, on `stores`.
const runAs = (w, job, who, minutes, stores = w.stores) => runJob(stores,
  job, w.input, optionsOf(w, who, later(minutes * MINUTE)))
  .catch((error) => ({ status: "crashed", error }));

// The steps an unbroken rename marks done, in order.
const stepNames = async (job) => {
  const w = await fresh();

  w.stores.jobs = watched(w.stores.jobs);
  assert.equal((await runJob(w.stores, job, w.input, w.options)).status,
    "done", "an unbroken rename ends done");

  return stepsDone(w.stores.jobs.writes, pathOf());
};

test("5. Cut at every write and run again, by the customer's next link, " +
  "the farm's rerun or the jobs, a rename ends as an uncut one does: one " +
  "record at the new address, none at the old, every grant once, every " +
  "order once, at most one notice.", async (t) => {
  quiet(t);

  const job = await renameJob();

  for (const who of Object.keys(RUNS)) {
    await everyCut(job, () => fresh(who), (w, { cut, mode }) =>
      moved(w, `${who}, cut at write ${cut} (${mode})`,
        { notices: who === "farm" ? 0 : null }));
  }

  const steps = await stepNames(job);

  assert.ok(steps.includes("record") && steps.includes("drop-record"),
    "the steps run");
  for (const [i, step] of steps.entries()) {
    const next = steps[i + 1];

    if (next) {
      const w = await fresh();

      await runAs(w, job, "customer", 0,
        cutAt(w.stores, pathOf(), step, "lose"));
      await runAs(w, job, "customer", 3,
        cutAt(w.stores, pathOf(), next, "throw"));
      await runAs(w, job, "jobs", 6);
      await moved(w, `cut at ${step}, then at ${next}`);
    }

    const w = await fresh();
    const stale = await runAs(w, job, "customer", 0, takenOverAt(w.stores,
      pathOf(), step, () => runAs(w, job, "jobs", 3)));

    assert.notEqual(stale.status, "done",
      `taken over at ${step}: the stale run stops`);
    await moved(w, `taken over at ${step}`);
  }
});

// No wording for a change cut short after the new address is reserved
// is approved yet: James gives it (Open choices, I). Set it here, as the
// verify endpoint's body, once he has.
const APPROVED = null;

test("6. The jobs finish a rename cut short at any write after `record` " +
  "within one run, with no one acting.", async (t) => {
  await t.test("cut at each step", async (s) => {
    const job = await renameJob();

    for (const step of await stepNames(job)) {
      for (const mode of ["throw", "lose"]) {
        await s.test(`cut at ${step} (${mode})`, async (u) => {
          quiet(u);

          const w = await fresh("customer", u);

          await runAs(w, job, "customer", 0,
            cutAt(w.stores, pathOf(), step, mode));
          await jobsAt(w, later(15 * MINUTE));
          await moved(w, `cut at ${step}`);
        });
      }
    }
  });

  const answers = [];

  await t.test("the customer's link, cut after the new address is " +
    "reserved", async (s) => {
    quiet(s);

    const w = await world(s);

    assert.equal((await askChange(w)).status, 200);
    answers.push(await follow(w, {
      stores: cutAt(w.stores, pathOf(), "record", "throw"),
    }));
    assert.ok(await getCustomer(w.stores, NEW), "the new address reserved");
    assert.ok(await getCustomer(w.stores, OLD), "and the change cut short");
    await jobsAt(w, later(15 * MINUTE));
    await moved(w, "finished by the jobs", { notices: 1 });
    assert.equal(recordOf(w.stores)?.end?.status, "done", "the job done");
  });

  await t.test("the page's words for that link", {
    todo: "wording awaits James (choice I)",
  }, () => {
    assert.ok(APPROVED, "choice I's answer approved");
    assert.deepEqual(answers[0]?.body, APPROVED);
  });
});

// What the farm's rerun says when another run holds the claim.
const BUSY = "This rename is busy in another run. Nothing changed. Run it " +
  "again in a minute.";

test("7. A second rerun while the first holds the claim answers busy and " +
  "changes nothing.", async (t) => {
  quiet(t);

  const w = await world(t);
  const held = gate();
  const mail = async (m) => {
    if (addressed(m, OLD)) await held.wait();

    return w.box.mail(m);
  };

  assert.equal((await askChange(w)).status, 200);

  const first = follow(w, { mail });

  await held.arrived;
  try {
    const before = snapshot(w.stores);
    // Inside the first run's lease, 12 s for a request.
    const again = await asFarm(w, { when: later(MINUTE / 12) });

    assert.equal(again.error?.message, BUSY, "answers busy");
    assert.equal(snapshot(w.stores), before, "changes nothing");
  } finally {
    held.free();
  }
  assert.equal((await first).body?.ok, true, "the first finishes");
  await moved(w, "finished", { notices: 1 });
});

const settle = (promise) => promise.then((value) => ({ value }),
  (error) => ({ error }));

test("8. A rename and a merge of the same address, or a deletion landing " +
  "it, never both move it: the second is refused, or parks " +
  "`move-refused` once the first froze it, and the ledger ends whole at " +
  "one address.", async (t) => {
  await t.test("a merge while the rename runs", async (s) => {
    quiet(s);

    const w = await world(s);
    let merged = null;

    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
    await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "freeze",
      async () => {
        merged = await settle(mergeCustomer(w.stores, OLD, OTHER, {
          apply: true, env: ENV, now: NOW,
        }));
      }) });
    assert.ok(merged, "the merge ran once the rename froze the ledger");
    assert.ok(merged.error, "the merge is refused");
    assert.deepEqual(await balances(w.stores, NEW), HELD, "whole at NEW");
    assert.deepEqual(await balances(w.stores, OTHER), NONE);
    assert.deepEqual(await balances(w.stores, OLD), NONE);
  });

  await t.test("a rename while a merge runs", async (s) => {
    quiet(s);

    const w = await world(s);
    let renamed = null;

    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });

    const racing = {
      ...w.stores,
      customers: interleaved(w.stores.customers,
        (method, key) => key === creditKey(OTHER), async () => {
          renamed = await asFarm(w);
        }),
    };

    await settle(mergeCustomer(racing, OLD, OTHER, {
      apply: true, env: ENV, now: NOW,
    }));
    assert.ok(renamed, "the rename ran once the merge froze the ledger");
    assert.ok(renamed.error
      || recordOf(w.stores)?.parked?.reason === "move-refused",
    "the rename is refused, or parks");
    assert.deepEqual(await balances(w.stores, OTHER), HELD,
      "whole at OTHER");
    assert.deepEqual(await balances(w.stores, NEW), NONE);
  });

  await t.test("a deletion landing it", async (s) => {
    quiet(s);

    const w = await world(s);

    // "throw": the base takes a lost answer on its record as made.
    await asFarm(w, { stores: cutAt(w.stores, pathOf(), "freeze", "throw") });
    assert.equal((await getLedger(w.stores, OLD)).movingTo, NEW, "frozen");

    // The farm's forget naming the closed OLD: never refused, its `land`
    // finishing the rename first (the deletion's criterion 23).
    const [forgot] = await Promise.allSettled([
      forgetCustomer(w.stores, OLD, {
        apply: true, by: "farmhand", env: ENV, now: later(MINUTE),
        mail: w.box.mail,
      }),
      jobsAt(w, later(MINUTE)),
    ]);

    assert.notEqual(forgot.reason?.message ?? forgot.value?.message, BUSY,
      "the deletion not refused busy");
    await jobsAt(w, later(15 * MINUTE));
    await jobsAt(w, later(40 * MINUTE));
    assert.equal(recordOf(w.stores)?.end?.status, "done",
      "the rename finished through its own job");
    for (const minutes of [60, 120, 240]) {
      if (w.stores.jobs.data.get(`job/deletion/${addressHash(NEW)}`)?.end) {
        break;
      }
      await jobsAt(w, later(minutes * MINUTE));
    }
    // The account taken away: the deletion followed it to NEW and deleted
    // it there (the deletion's criterion 29).
    await followedTo(w, "the deletion", { from: OLD, to: NEW, by: "farm",
      amount: HELD.giftCard });
    assert.deepEqual(await balances(w.stores, NEW), NONE, "nothing at NEW");
    assert.deepEqual(await balances(w.stores, OLD), NONE);
    assert.equal(await getCustomer(w.stores, OLD), null, "none at OLD");
  });
});

// The rename's freeze refused after `record`: another move froze OLD
// toward OTHER between the start's read and the freeze.
const refusedAfterRecord = async (w) => {
  await saveCustomer(w.stores, { email: OTHER, name: "Sam" });

  return asFarm(w, { mail: w.box.mail, stores: takenOverAt(w.stores,
    pathOf(), "record", async () => {
      await w.stores.customers.set(creditKey(OLD), {
        ...await getLedger(w.stores, OLD), movingTo: OTHER,
        movingSince: NOW.toISOString(),
      });
    }) });
};

test("9. A freeze refused after `record` parks `move-refused` with one " +
  "alert carrying the guide, and the rerun with `--resume` finishes once " +
  "the other move is done.", async (t) => {
  quiet(t);

  const w = await world(t);

  await refusedAfterRecord(w);
  assert.equal(recordOf(w.stores)?.parked?.reason, "move-refused");

  const alerts = alertsOf(w, "job.rename.move-refused");

  assert.equal(alerts.length, 1, "one alert");

  const text = textOf(alerts[0]);
  const known = realCommands();

  assert.match(text, /bin\/nff jobs stuck/);
  // 2026-12-16: the guide named `customers rename ... --resume`, which
  // needs the addresses the alert masks (criterion 25).
  assert.match(text, /bin\/nff jobs resume rename/);
  for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
    assert.ok(known.has(command), `bin/nff ${command} is real`);
  }
  for (const email of [OLD, NEW, OTHER]) {
    assert.ok(!text.toLowerCase().includes(email), "names no address");
  }

  // The other move finished, then the farm's rerun.
  await landedMove(w.stores, OLD, OTHER, { now: later(HOUR) });

  const { error } = await asFarm(w, {
    resume: true, mail: w.box.mail, when: later(HOUR + MINUTE),
  });

  assert.equal(error, undefined, "the rerun goes");
  assert.equal(recordOf(w.stores)?.end?.status, "done", "finished");
  assert.deepEqual(await balances(w.stores, OTHER), HELD,
    "the ledger whole where the other move took it");
  assert.deepEqual(await balances(w.stores, NEW), NONE);
  assert.equal(alertsOf(w, "job.rename.move-refused").length, 1,
    "no second alert");
});
