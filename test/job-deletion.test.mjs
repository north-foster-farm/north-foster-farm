// Criteria tests for phase 6 of #1044 (Credit ledger: refund retries
// and cut-short moves after the gift card kind): account deletion on
// the base for resumable jobs (docs/resumable-jobs.md, "Account
// deletion and its gift cards", "Phase 6's criteria"), criteria 2 to 6,
// 8, 10, 11 and the two numbered 12. Criteria 7, 9 and 13 to 21 are
// test/job-deletion-2.test.mjs. Criterion 1 is the landed deletion
// tests themselves. One test per criterion, named for it.
//
// Written from the document, before the job was built, by an agent that
// does not build it. What each test expects is the contract. The world
// is test/job-deletion-kit.mjs, whose header and comments name the seams
// the tests rely on beyond the document's words:
// - The job is the entry of lib/jobs.mjs `JOBS` named "deletion", its
//   record `job/deletion/<addressHash(email)>` in the jobs store.
// - The account page's endpoint passes its `mail` on to the deletion.
// - forgetCustomer keeps its signature and its answer ({ ok, wait,
//   message }), and takes `runner: "cli"` from the farm's command and
//   `resume: true` from its `--resume`.
// - The farm's alert for a park is "Site alert: job.deletion.<reason>"
//   to DEV_NOTIFICATIONS_EMAIL, through the run's `mail`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeCustomer } from "../netlify/functions/lib/admin.mjs";
import {
  GIFT_CARD, creditBalance, getLedger, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { WAIT } from "../netlify/functions/lib/forget.mjs";
import {
  cardBalance, findByCode, getCard,
} from "../netlify/functions/lib/giftcards.mjs";
import { getGroupRecord } from "../netlify/functions/lib/groups.mjs";
import {
  getCustomer, getOrder, saveCheckout,
} from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  NO_SECRET, ROTATED, cliEnv, jobsCli,
} from "./job-cardsend-kit.mjs";
import {
  ALREADY, FINAL, HOUR, MINUTE, NOW, PAT, PROFILE, SANDBOX, addressed,
  alertsOf, ask, asCustomer, codesTo, cutAt, cutWrite, gone, holdsNone,
  jobsAt, keyOf,
  later, lettersTo, mailTo, moneyKept, patOrder, realCommands, recordOf,
  reissued, squareBehind, stored, taking, textOf, world,
} from "./job-deletion-kit.mjs";
import {
  MOVES, MOVE_ENV, PAT_PROFILE, SAM, SAM_AMOUNT, SAM_PROFILE, deletesOf,
  moveWorld,
} from "./job-deletion-moves.mjs";
import { snapshot } from "./job-kit.mjs";
import { cutAt as cutMoveAt } from "./job-steps.mjs";
import { gate } from "./job-toy.mjs";

// Every store but the jobs store, whose record and alert marks are the
// base's own.
const domain = (stores) => {
  const { jobs, ...rest } = stores;

  return jobs ? snapshot(rest) : snapshot(stores);
};

// A guide's numbered step `n`.
const step = (n) => new RegExp(`(?:^|[\\s>"(])${n}[.)]\\s+\\S`);

// Each `bin/nff group action` the text names is a real command.
const commandsReal = (text, what) => {
  const used = [...text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)]
    .map((m) => m[1]);
  const known = realCommands();

  assert.ok(used.length > 0, `${what} names bin/nff commands`);
  for (const command of used) {
    assert.ok(known.has(command), `${what}: bin/nff ${command} is real`);
  }
};

// `promise`, or a failure after `ms` of real time.
const within = (promise, ms, what) => Promise.race([promise,
  new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`${what}: no answer`)), ms).unref();
  })]);

test("2. Each wait answers 409 with today's words and writes nothing.",
  async (t) => {
    const waits = {
      open: { orders: [patOrder("NFF-2610-OPEN", { status: "paid" })] },
      return: { orders: [patOrder("NFF-2610-RET", { returns: [
        { id: "R1", reason: "", skus: ["EGG"], status: "requested" },
      ] })] },
      checkout: { checkout: true },
    };

    for (const [wait, { orders = [], checkout }] of Object.entries(waits)) {
      await t.test(wait, async (s) => {
        quiet(s);

        const w = await world(s, { amount: 3_000, orders });

        if (checkout) {
          await saveCheckout(w.stores, {
            key: "attempt-1", paypalOrderId: "PAYPAL_ORDER_1",
            order: { customer: { email: PAT.email } },
          });
        }

        const before = stored(w.stores);
        const answer = await ask(w);

        assert.equal(answer.status, 409);
        assert.equal(answer.message, WAIT[wait], "today's words");
        assert.equal(stored(w.stores), before, "nothing written");
      });
    }
  });

test("3. A deletion with no gift card money deletes every record naming " +
  "the address and answers 200.", async (t) => {
  quiet(t);

  const asked = squareBehind(t, () => false);
  const w = await world(t, {
    orders: [patOrder("NFF-2610-DONE", { profile: PROFILE })],
  });

  await w.stores.customers.set("messages/m-1", {
    email: PAT.email, at: NOW.toISOString(), message: "A question",
  });

  const answer = await ask(w, { env: SANDBOX });

  assert.equal(answer.status, 200);
  assert.deepEqual(asked, [`DELETE /v2/customers/${PROFILE}`],
    "the Square profile Pat's order names, deleted");
  assert.equal(await getCustomer(w.stores, PAT.email), null);
  gone(w, "deleted");
});

test("4. A deletion with gift card money sends one email with each code, " +
  "the codes working, and the ledger, record and marks gone.",
async (t) => {
  quiet(t);

  const w = await world(t, { amount: 30_000 });
  const answer = await asCustomer(w);

  assert.equal(answer.ok, true);
  assert.equal(lettersTo(w), 1, "one email");
  assert.ok(codesTo(w).length > 0, "with the codes");
  await moneyKept(w, "deleted");
  assert.equal(await getCustomer(w.stores, PAT.email), null, "no record");
  gone(w, "deleted");

  const record = recordOf(w.stores);

  assert.ok(!record || record.end?.status === "done",
    "the job's record ended");
});

// Square's sandbox and Resend, with neither secret.
const SECRETLESS = Object.fromEntries(Object.entries(MOVE_ENV)
  .filter(([name]) => !/SECRET$/.test(name)));

// Sam's merge into Pat's address cut short and live, Pat holding no
// money of her own: Sam's ledger frozen toward Pat's address when
// `frozen` (cut as the freeze is marked done), and not yet frozen, its
// `start` saved, otherwise (the first cut that leaves it so). Every
// request goes to the world's Square and Resend. -> the world
const mergeLive = async (s, { frozen }) => {
  const net = { fetch: null };

  s.mock.method(globalThis, "fetch", (...args) => net.fetch(...args));
  for (let n = 1; n <= 40; n += 1) {
    const w = await moveWorld(s, "merge", { amount: 0 });
    const stores = frozen ? cutMoveAt(w.stores, MOVES.merge.path, "freeze",
      "throw") : cutWrite(w.stores, n, "throw");

    net.fetch = w.net.fetchImpl;
    w.time(NOW);
    await mergeCustomer(stores, SAM.email, PAT.email, {
      apply: true, by: "farmhand", env: SECRETLESS, now: NOW,
      mail: w.box.mail, fetchImpl: w.net.fetchImpl,
    }).catch(() => null);

    const record = w.stores.jobs.data.get(MOVES.merge.path);
    const toward = (await getLedger(w.stores, SAM.email))?.movingTo ?? null;

    // A merge not yet frozen has its `start` saved, so that `land`
    // lands it (step 1): one that never saved it holds no place.
    if (record && !record.end && (record.state ?? null) !== null
      && toward === (frozen ? PAT.email : null)) {
      return w;
    }
  }
  throw new assert.AssertionError({
    message: `no cut leaves the merge live, ${frozen ? "" : "not "}frozen`,
  });
};

// Criterion 5 with the money at the address from the start.
const parksAtStart = async (s) => {
  quiet(s);

  const w = await world(s, { amount: 4_000 });
  const before = domain(w.stores);
  const answer = await ask(w, { env: NO_SECRET });

  assert.equal(answer.status, 409);
  assert.equal(answer.message, FINAL, "the final message");
  assert.doesNotMatch(String(answer.message), /try again|few minutes/i);
  assert.equal(domain(w.stores), before, "nothing written");
  assert.equal(recordOf(w.stores)?.parked?.reason, "no-secret");

  const text = oneAlert(w, "job.deletion.no-secret");
  assert.match(text, /GIFT_CARD_CODE_SECRET/, "names the secret to set");
  // The guide's step 2 (2026-12-16): the key alone, which the alert
  // names, since it masks the address.
  assert.ok(text.includes(`bin/nff jobs resume deletion ${keyOf()}`)
    || text.includes("bin/nff jobs resume deletion <key>"), "and the way out");
  assert.doesNotMatch(text, /customers forget/, "never by the address");
  holdsNone(text, { emails: [PAT.email] }, "the alert");
};

// The one alert of `kind`, its steps numbered. -> its text
const oneAlert = (w, kind) => {
  const alerts = alertsOf(w, kind);

  assert.equal(alerts.length, 1, "one alert");

  const text = textOf(alerts[0]);

  assert.ok(step(1).test(text) && step(2).test(text), "numbered steps");

  return text;
};

// Pat's request a minute on with neither secret set: the final
// message, parked `no-secret` at `at`, and one alert.
const parkedNoSecretAt = async (w, at) => {
  const answer = await ask(w, { env: SECRETLESS, when: later(MINUTE) });

  assert.equal(answer.status, 409);
  assert.equal(answer.message, FINAL, "the final message");
  assert.deepEqual([recordOf(w.stores)?.parked?.reason,
    recordOf(w.stores)?.parked?.step], ["no-secret", at],
  `parked \`no-secret\` at \`${at}\``);
  assert.equal(alertsOf(w, "job.deletion.no-secret").length, 1,
    "one alert");
};

test("5. With neither secret set, a deletion that must make cards parks " +
  "`no-secret` with nothing of its own written, raises one alert with " +
  "the guide, and answers with the final message, with no \"try " +
  "again\". The money `land` brings in counts: a move it finished " +
  "stands, and the park comes before `square-profiles`.", async (t) => {
  await t.test("money at the address", (s) => parksAtStart(s));
  await t.test("money a merge frozen into the address brings in: seen " +
    "at `start`, parked there", async (s) => {
    quiet(s);

    const w = await mergeLive(s, { frozen: true });
    const before = domain(w.stores);
    await parkedNoSecretAt(w, "start");
    assert.equal(domain(w.stores), before, "nothing written");
    assert.equal(w.stores.jobs.data.get(MOVES.merge.path)?.end ?? null, null,
      "the merge still live");
  });
  await t.test("money only a merge not yet frozen shows: parked at " +
    "`land`, the merge it finished standing", async (s) => {
    quiet(s);

    const w = await mergeLive(s, { frozen: false });
    await parkedNoSecretAt(w, "land");
    // The move `land` finished stands.
    assert.ok(w.stores.jobs.data.get(MOVES.merge.path)?.end,
      "the merge ended");
    assert.equal(await creditBalance(w.stores, PAT.email, later(HOUR),
      GIFT_CARD), SAM_AMOUNT, "its money at Pat's address");
    assert.equal((await getGroupRecord(w.stores, "vff"))?.host, PAT.email,
      "its group hosted from Pat's address");
    // Nothing of the deletion's own.
    assert.equal(deletesOf(w, PAT_PROFILE) + deletesOf(w, SAM_PROFILE), 0,
      "no Square customer deleted");
    assert.ok(await getCustomer(w.stores, PAT.email), "the account stands");
    for (const id of ["NFF-2610-PATA", "NFF-2610-SAMA"]) {
      assert.equal((await getOrder(w.stores, id))?.customer?.email,
        PAT.email, `${id} unscrubbed, at Pat's address`);
    }
    assert.equal((await getLedger(w.stores, PAT.email)).closing, undefined,
      "the ledger open");
    assert.deepEqual(await reissued(w.stores), [], "no card made");
    assert.equal(lettersTo(w), 0, "no email to Pat");
    assert.ok(w.net.resend.contacts.some((c) => c.email === PAT.email),
      "Pat's Farm News contact kept");
  });
});

test("6. Square unreachable at `square-profiles` answers with the final " +
  "message, and the jobs finish the deletion once Square answers.",
async (t) => {
  quiet(t);

  let down = true;
  const asked = squareBehind(t, () => down);
  const w = await world(t, {
    amount: 3_000, orders: [patOrder("NFF-2610-SQ", { profile: PROFILE })],
  });
  const answer = await ask(w, { env: SANDBOX });

  assert.equal(answer.status, 409);
  assert.equal(answer.message, FINAL, "the final message");
  assert.ok(await getCustomer(w.stores, PAT.email), "the account stays");
  assert.deepEqual(await reissued(w.stores), [], "no card made yet");
  assert.equal(mailTo(w).length, 0, "nothing emailed yet");

  down = false;
  await jobsAt(w, later(HOUR + MINUTE), { env: SANDBOX });
  assert.ok(asked.includes(`DELETE /v2/customers/${PROFILE}`));
  assert.equal(lettersTo(w), 1, "one email");
  await moneyKept(w, "finished by the jobs");
  gone(w, "finished by the jobs");
});

test("8. A second request while the job runs or is parked answers 409, " +
  "\"Your account is already being deleted.\", and changes nothing.",
async (t) => {
  await t.test("parked", async (s) => {
    quiet(s);

    const w = await world(s, { amount: 4_000 });

    await ask(w, { env: NO_SECRET });
    assert.equal(recordOf(w.stores)?.parked?.reason, "no-secret", "parked");

    const before = stored(w.stores);
    const sent = w.box.sent.length;
    const again = await ask(w, { env: NO_SECRET, when: later(5 * MINUTE) });

    assert.equal(again.status, 409);
    assert.equal(again.message, ALREADY);
    assert.equal(stored(w.stores), before, "nothing changed");
    assert.equal(w.box.sent.length, sent, "nothing sent, no second alert");
  });

  await t.test("running", async (s) => {
    quiet(s);

    const w = await world(s, { amount: 4_000 });
    const held = gate();
    const mail = async (m) => {
      if (addressed(m, PAT.email)) await held.wait();

      return w.box.mail(m);
    };
    const first = asCustomer(w, { mail });

    await within(held.arrived, 2_000, "the first request's email");
    try {
      const before = stored(w.stores);
      const again = await within(ask(w), 2_000, "the second request");

      assert.equal(again.status, 409);
      assert.equal(again.message, ALREADY);
      assert.equal(stored(w.stores), before, "nothing changed");
    } finally {
      held.free();
    }
    assert.equal((await first).ok, true, "the first goes on");
    assert.equal(lettersTo(w), 1, "one email");
  });
});

// Pat's deletion of 30_000 whose email went and whose answer was lost,
// so the email may have gone. -> { w, emailed }, its codes
const emailedThenLost = async (t) => {
  const w = await world(t, { amount: 30_000 });

  await asCustomer(w, { mail: taking(w) });

  const emailed = codesTo(w);

  assert.equal(emailed.length, 1, "the first email's code");

  return { w, emailed };
};

test("10. A code secret changed after `email` may have gone parks " +
  "`secret-changed` with one alert carrying the guide, the emailed code " +
  "left working, and no second email.", async (t) => {
  const retries = {
    "Pat asks again": (w) => asCustomer(w, {
      env: ROTATED, when: later(20 * MINUTE),
    }),
    "the jobs": (w) => jobsAt(w, later(HOUR + MINUTE), { env: ROTATED }),
  };

  for (const [what, retry] of Object.entries(retries)) {
    await t.test(what, async (s) => {
      quiet(s);

      const { w, emailed } = await emailedThenLost(s);
      const card = await findByCode(w.stores, emailed[0]);
      const sent = mailTo(w).length;

      await retry(w);
      await jobsAt(w, later(2 * HOUR + MINUTE), { env: ROTATED });
      assert.equal(recordOf(w.stores)?.parked?.reason, "secret-changed");
      assert.equal((await findByCode(w.stores, emailed[0]))?.number,
        card.number, "the emailed code still opens its card");
      assert.equal(cardBalance(await getCard(w.stores, card.number)),
        30_000, "with its value");
      assert.equal(mailTo(w).length, sent, "no second email");

      const text = oneAlert(w, "job.deletion.secret-changed");
      assert.match(text, /bin\/nff jobs resume deletion/);
      assert.match(text, /bin\/nff jobs stuck/);
      assert.match(text, /GIFT_CARD_CODE_SECRET/, "names the secret");
      commandsReal(text, "the guide");
      holdsNone(text, { emails: [PAT.email], codes: emailed }, "the alert");
    });
  }
});

// The deletion parked `secret-changed` by the jobs, as criterion 10 has
// it. -> { w, emailed }
const parkedChanged = async (t) => {
  const parked = await emailedThenLost(t);

  await jobsAt(parked.w, later(HOUR + MINUTE), { env: ROTATED });
  assert.equal(recordOf(parked.w.stores)?.parked?.reason, "secret-changed",
    "parked");

  return parked;
};

const resume = (w, when, envOf) => {
  w.time(when);

  return jobsCli(w, "resume", ["deletion", keyOf()], { when, envOf });
};

test("11. A `secret-changed` park passed with the secret set back sends " +
  "the same codes once more, and passed with the secret still changed " +
  "stops each old code and sends one email with the new codes.",
async (t) => {
  await t.test("the secret set back", async (s) => {
    quiet(s);

    const { w, emailed } = await parkedChanged(s);
    const from = mailTo(w).length;

    await resume(w, later(2 * HOUR), cliEnv);

    const again = mailTo(w).slice(from);

    assert.equal(new Set(again.map((m) => m.idempotencyKey || m.subject))
      .size, 1, "one email more");
    assert.deepEqual(codesTo({ box: { sent: again } }), emailed,
      "with the same codes");
    gone(w, "finished");
    assert.equal(recordOf(w.stores)?.end?.status, "done");
  });

  await t.test("the secret still changed", async (s) => {
    quiet(s);

    const { w, emailed } = await parkedChanged(s);
    const from = mailTo(w).length;

    await resume(w, later(2 * HOUR), ROTATED);

    const again = mailTo(w).slice(from);
    const fresh = codesTo({ box: { sent: again } });

    assert.equal(new Set(again.map((m) => m.idempotencyKey || m.subject))
      .size, 1, "one email more");
    assert.ok(fresh.length > 0 && fresh.every((c) => !emailed.includes(c)),
      "with new codes");
    for (const code of emailed) {
      assert.equal(await findByCode(w.stores, code), null,
        "each old code stopped");
    }
    await moneyKept(w, "under new codes", { codes: fresh });
    gone(w, "finished");
    assert.equal(recordOf(w.stores)?.end?.status, "done");
  });
});

test("12a. A code secret changed before `email` started sets the codes " +
  "from the new secret, and the one email carries those.", async (t) => {
  quiet(t);

  const w = await world(t, { amount: 30_000 });

  await asCustomer(w, { stores: cutAt(w.stores, "cards", "throw") });
  assert.equal(mailTo(w).length, 0, "stopped before its email");
  await jobsAt(w, later(HOUR + MINUTE), { env: ROTATED });
  assert.equal(recordOf(w.stores)?.parked ?? null, null, "not parked");
  assert.equal(lettersTo(w), 1, "one email");
  await moneyKept(w, "under the new secret");
  gone(w, "finished");
});

test("12b. A refusal after `close` and before `numbers` (an unrecorded " +
  "order's hold) reopens the ledger this record closed and leaves the " +
  "account as it was.", async (t) => {
  quiet(t);

  const w = await world(t, { amount: 5_000 });

  await spendCredit(w.stores, PAT.email, {
    orderId: "NFF-2610-HOLD", amount: 2_000, now: NOW, kind: GIFT_CARD,
  });

  const answer = await ask(w);
  const ledger = await getLedger(w.stores, PAT.email);
  const record = recordOf(w.stores);

  assert.equal(answer.status, 409, "refused");
  assert.equal(ledger.closing, undefined, "the ledger open again");
  assert.equal(await creditBalance(w.stores, PAT.email, NOW, GIFT_CARD),
    3_000, "its money where it was");
  assert.ok(await getCustomer(w.stores, PAT.email), "the account stays");
  assert.deepEqual(await reissued(w.stores), [], "no card made");
  assert.equal(mailTo(w).length, 0, "nothing emailed");
  assert.ok(!record || record.end?.status === "refused", "refused");
});
