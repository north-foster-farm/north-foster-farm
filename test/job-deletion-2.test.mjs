// Criteria tests for phase 6 of #1044, account deletion on the job base
// (docs/resumable-jobs.md, "Account deletion and its gift cards"),
// criteria 7, 9 and 13 to 21, with the row of "Records already written"
// for a closed ledger with no deletion record (criteria 13 and 19).
// Criteria 2 to 12 are test/job-deletion.test.mjs, whose header names
// the seams. Beyond those:
// - A run of the job takes the input `{ email, by }`, `by` the terms'
//   "customer" or "farm", and runJob's options.
// - A card the deletion makes anonymous holds `anonymous: true` and no
//   buyer (Steps, `card-scrub`).
// - The jobs run (lib/jobs.mjs runJobs) runs the deletion's legacy
//   finder and resumes the deletion with its own env and mail.
//
// Written from the document, before the job was built, by an agent that
// does not build it. What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  mergeCustomer, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import {
  CLOSED_MS, GIFT_CARD, closeLedger, creditKey, getLedger,
  grantGiftCard, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { swapCard } from "../netlify/functions/lib/giftcard-records.mjs";
import {
  cardBalance, findByCode, getCard, issueCard,
} from "../netlify/functions/lib/giftcards.mjs";
import { runJob } from "../netlify/functions/lib/job-base.mjs";
import {
  getCustomer, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, DAY_OF, MESSAGE, NO_SECRET, ROTATED, cliEnv, jobsCli,
} from "./job-cardsend-kit.mjs";
import {
  BEA, DAY, FINAL, HOUR, MINUTE, NOW, PAT, PROFILE, ROBIN, SANDBOX, alertsOf,
  ask, asCustomer, asFarm, codesTo, cutAt, deletionJob, deletionLettersTo, gone,
  holdsNone, jobsAt, keyOf, later, lettersTo, mailTo, moneyKept, paidAround,
  pathOf, patOrder,
  recordOf, refusing, reissued, squareBehind, stepsDone, stored, takenOverAt,
  taking, textOf, tombstoneAt, world,
} from "./job-deletion-kit.mjs";
import { followedTo } from "./job-deletion-moves.mjs";
import { everyCut, watched } from "./job-kit.mjs";
import { cutAt as cutMoveAt } from "./job-steps.mjs";

const AMOUNT = 30_000;

// Every write the job's runs made checked, after a run of every kind.
const ends = async (w, where) => {
  assert.equal(lettersTo(w), 1, `${where}: one email`);
  await moneyKept(w, where);
  gone(w, where);
  holdsNone(stored(w.stores), { codes: codesTo(w) },
    `${where}: nothing stored`);
};

// The runs of criterion 7: who asks first and who runs it again.
const RUNS = {
  customer: { runner: "request", by: "customer", as: "customer" },
  farm: { runner: "cli", by: "farm", as: "farmhand" },
  jobs: { runner: "jobs", by: "customer", as: "jobs" },
};

const optionsOf = (w, who, when) => ({
  clock: () => when, now: () => when, env: cliEnv, mail: w.box.mail,
  runner: RUNS[who].runner, by: RUNS[who].as,
});

const fresh = async (who = "customer") => {
  const w = await world(null, { amount: AMOUNT });

  return { ...w, input: { email: PAT.email, by: RUNS[who].by },
    options: optionsOf(w, who, NOW) };
};

// The steps an unbroken deletion marks done, in order.
const stepNames = async (job) => {
  const w = await fresh();

  w.stores.jobs = watched(w.stores.jobs);

  const result = await runJob(w.stores, job, w.input, w.options);

  assert.equal(result.status, "done", "an unbroken deletion ends done");

  return stepsDone(w.stores.jobs.writes);
};

// Runs `who` at `minutes` after NOW on `stores` until it ends.
const runAs = (w, job, who, minutes, stores = w.stores) => runJob(stores,
  job, w.input, optionsOf(w, who, later(minutes * MINUTE)))
  .catch((error) => ({ status: "crashed", error }));

test("7. A deletion cut at every write and run again, by the customer, " +
  "the farm or the jobs, ends as an uncut one does: one email, the same " +
  "codes, every record gone.", async (t) => {
  quiet(t);

  const job = await deletionJob();

  for (const who of Object.keys(RUNS)) {
    await everyCut(job, () => fresh(who), (w, { cut, mode }) =>
      ends(w, `${who}, cut at write ${cut} (${mode})`));
  }

  const steps = await stepNames(job);

  assert.ok(steps.includes("numbers") && steps.includes("cards"),
    "the money steps run");
  for (const [i, step] of steps.entries()) {
    const next = steps[i + 1];

    if (next) {
      const w = await fresh();

      await runAs(w, job, "customer", 0, cutAt(w.stores, step, "lose"));
      await runAs(w, job, "farm", 3, cutAt(w.stores, next, "throw"));
      await runAs(w, job, "jobs", 6);
      await ends(w, `cut at ${step}, then at ${next}`);
    }

    const w = await fresh();
    const stale = await runAs(w, job, "customer", 0,
      takenOverAt(w.stores, step, () => runAs(w, job, "jobs", 3)));

    assert.notEqual(stale.status, "done", `taken over at ${step}: the ` +
      "stale run stops");
    await ends(w, `taken over at ${step}`);
  }
});

const ticks = async (n) => {
  for (let i = 0; i < n; i += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

// Pat's deletion stopped after its cards were made and before their
// email, as a function killed there leaves it.
const stoppedAfterCards = async (t) => {
  const w = await world(t, { amount: AMOUNT });

  await asCustomer(w, { stores: cutAt(w.stores, "cards", "throw") });
  assert.equal(mailTo(w).length, 0, "stopped before its email");
  assert.ok(await getCustomer(w.stores, PAT.email), "the account still here");

  return w;
};

test("9. The jobs dropping a deletion while the customer asks again send " +
  "one email, the deletion's or the kept account's, never both, in every " +
  "ordering.", async (t) => {
  quiet(t);

  const when = later(2 * HOUR);
  const seen = {};

  for (let d = 0; d < 30; d += 1) {
    const w = await stoppedAfterCards(t);

    await saveOrder(w.stores, patOrder("NFF-2610-OPEN", { status: "paid" }),
      later(30 * MINUTE));

    const dropping = jobsAt(w, when);
    // The order is done just as Pat asks again.
    const asking = (async () => {
      await ticks(d);
      await saveOrder(w.stores, patOrder("NFF-2610-OPEN"), when);

      return ask(w, { when });
    })();

    await Promise.allSettled([dropping, asking]);

    const tag = `${lettersTo(w)}: ${mailTo(w).map((m) => m.subject)
      .join(" + ")}`;

    seen[tag] = (seen[tag] || 0) + 1;
  }
  assert.deepEqual(Object.keys(seen).filter((tag) => !tag.startsWith("1:")),
    [], `one email in every ordering: ${JSON.stringify(seen)}`);
});

test("13. A ledger closed before the base is never reopened by " +
  "`release`, and its cards keep the keys its own `closing` made.",
async (t) => {
  await t.test("never reopened", async (s) => {
    quiet(s);

    const w = await world(s, { amount: 5_000 });

    // A hold for an order never recorded, then the close of a deletion
    // from before the base.
    await spendCredit(w.stores, PAT.email, {
      orderId: "NFF-2610-HOLD", amount: 2_000, now: NOW, kind: GIFT_CARD,
    });
    await closeLedger(w.stores, PAT.email, { now: NOW });

    const { closing } = await getLedger(w.stores, PAT.email);

    assert.ok(closing, "closed before the base");
    await jobsAt(w, later(CLOSED_MS + MINUTE));
    assert.equal((await getLedger(w.stores, PAT.email)).closing, closing,
      "the jobs leave it closed");
    await ask(w, { when: later(CLOSED_MS + 10 * MINUTE) });
    assert.equal((await getLedger(w.stores, PAT.email)).closing, closing,
      "and so does Pat's request");
  });

  await t.test("its cards keep their keys", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await asCustomer(w, { mail: refusing(w) });

    const made = (await reissued(w.stores)).map((c) => [c.number, c.key]);

    assert.equal(made.length, 1, "its card made");
    // As before the base: the closed ledger and no deletion record.
    w.stores.jobs.data.delete(pathOf());
    await jobsAt(w, later(CLOSED_MS + 2 * MINUTE));
    assert.deepEqual((await reissued(w.stores))
      .map((c) => [c.number, c.key]), made, "the same card, no other");
    await ends(w, "finished");
  });
});

test("14. A deletion past `cards` is never given up: one failing at " +
  "every try parks `tries`, the farm is told once, and its cards keep " +
  "the money with the ledger closed, however old the record grows.",
async (t) => {
  quiet(t);

  const w = await world(t, { amount: AMOUNT });
  const mail = refusing(w);

  await asCustomer(w, { mail });
  // Past any day-old cutoff: a week of runs, then a month.
  for (const hours of [1, 2, 3, 4, 5, 6, 25, 26, 49, 7 * 24, 30 * 24]) {
    await jobsAt(w, later(hours * HOUR + MINUTE), { mail });
  }
  assert.equal(recordOf(w.stores)?.parked?.reason, "tries");
  assert.equal(recordOf(w.stores)?.end, null, "never given up");
  assert.equal(alertsOf(w, "job.deletion.tries").length, 1,
    "told once");
  assert.equal(alertsOf(w, "job.deletion.refused-late").length, 0,
    "no late refusal");

  const cards = await reissued(w.stores);

  assert.equal(cards.length, 1, "its card kept");
  assert.equal(cardBalance(cards[0]), AMOUNT, "with the money");
  assert.ok((await getLedger(w.stores, PAT.email)).closing,
    "the ledger left closed, nothing given back");
});

test("15. An open order found by `recheck` takes the drop branch: one " +
  "kept email, the ledger reopened, the cards left working.", async (t) => {
  const lines = logsOf(t);
  const w = await world(t, { amount: AMOUNT });
  // A checkout begun before the deletion, its payment landing once the
  // cards are made: the open order `recheck` finds (2026-12-16).
  const paid = await paidAround(w, async () => {
    await asCustomer(w, { stores: cutAt(w.stores, "cards", "throw") });
    assert.equal(mailTo(w).length, 0, "stopped before its email");
  });

  assert.equal(paid.status, 200, "the order recorded");
  await jobsAt(w, later(HOUR + MINUTE));
  assert.equal(deletionLettersTo(w), 1, "one email");
  await moneyKept(w, "dropped");
  assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
  assert.equal((await getLedger(w.stores, PAT.email)).closing, undefined,
    "the ledger reopened");
  assert.ok(lines.some((l) => l.includes("credit.closed_refused")
    && /"wait":"open"/.test(l)), "logged as now");
});

// Whether `value` holds Pat's name or address anywhere.
const namesPat = (value) => {
  const text = JSON.stringify(value).toLowerCase();

  return text.includes(PAT.email) || text.includes(PAT.name.toLowerCase());
};

// The keys, at any depth, of a buyer's Square details that hold a value.
const BUYER_KEYS = /^(?:customer_?id|last_?4|last_?four|receipt_?url)$/i;
const buyerKeys = (value, at = "") => {
  if (!value || typeof value !== "object") return [];

  return Object.entries(value).flatMap(([key, held]) => [
    ...(BUYER_KEYS.test(key) && ![null, undefined, ""].includes(held)
      ? [`${at}${key}`] : []),
    ...buyerKeys(held, `${at}${key}.`),
  ]);
};

test("16. A card the account bought, not yet sent, has no buyer at once, " +
  "goes on its day from \"an anonymous gifter\", and keeps its message " +
  "until the send job sends it, then has none.", async (t) => {
  quiet(t);

  const w = await world(t);
  const { card } = await issueCard(w.stores, {
    amount: 5_000, buyer: PAT, recipient: ROBIN, message: MESSAGE,
    deliverOn: DAY_OF, origin: "site", now: NOW,
  });

  // Sold through Square: the sale's ids are kept on the card.
  await swapCard(w.stores, card.number, (stored) => ({ ...stored, square: {
    orderId: "SQ-ORDER-1", paymentId: "SQ-PAY-1",
    customerId: "SQ-CUSTOMER-1",
  } }));
  assert.equal((await ask(w)).status, 200, "deleted");

  const pending = await getCard(w.stores, card.number);

  assert.equal(pending.anonymous, true, "anonymous at once");
  assert.equal(pending.buyer ?? null, null, "no buyer");
  assert.equal(namesPat(pending), false, "no detail of the buyer");
  assert.deepEqual(buyerKeys(pending), [], "no Square detail of the buyer");
  assert.equal(pending.message, MESSAGE, "the message kept");
  assert.equal(pending.deliverOn, DAY_OF, "and the day");

  await jobsAt(w, AT_EIGHT);

  const letters = mailTo(w, ROBIN.email);

  assert.equal(letters.length, 1, "it goes on its day");
  assert.match(textOf(letters[0]), /an anonymous gifter/i);
  assert.ok(textOf(letters[0]).includes(MESSAGE), "with the message");
  assert.equal(namesPat(textOf(letters[0])), false, "naming no buyer");
  assert.equal((await getCard(w.stores, card.number)).message || "", "",
    "the message cleared once sent");
});

test("17. A card sent to the address is scrubbed by the deletion.",
  async (t) => {
    quiet(t);

    const w = await world(t);
    const { card } = await issueCard(w.stores, {
      amount: 4_000, buyer: BEA, recipient: PAT, deliverOn: DAY_OF,
      origin: "site", now: NOW,
    });

    await jobsAt(w, AT_EIGHT);
    assert.equal(mailTo(w).length, 1, "sent to Pat");
    assert.equal((await ask(w, { when: later(3 * DAY) })).status, 200);

    const scrubbed = await getCard(w.stores, card.number);

    assert.equal(namesPat(scrubbed), false, "Pat gone from the card");
    assert.equal(cardBalance(scrubbed), 4_000, "its money kept");
  });

test("18. A move frozen into or out of the address is landed through its " +
  "own job before the close.", async (t) => {
  await t.test("frozen before the base, landed through `landMove`",
    async (s) => {
      quiet(s);

      const w = await world(s, { amount: 20_000 });
      const SAM = "sam.moving@example.com";

      await grantGiftCard(w.stores, SAM, {
        amount: 10_000, card: "2026-950", now: NOW,
      });
      await w.stores.customers.set(creditKey(SAM), {
        ...await getLedger(w.stores, SAM), movingTo: PAT.email,
        movingSince: NOW.toISOString(),
      });
      w.amount = AMOUNT;
      assert.equal((await asCustomer(w)).ok, true, "deleted");
      assert.equal((await getLedger(w.stores, SAM)).movingTo, undefined,
        "the move landed");
      await ends(w, "with the move's money");
    });

  await t.test("frozen into it by a merge job", async (s) => {
    quiet(s);

    const w = await world(s, { amount: 20_000 });
    const SAM = "sam.merging@example.com";
    const path = `job/merge/${addressHash(SAM)}`;

    await saveCustomer(w.stores, { email: SAM, name: "Sam" });
    await grantGiftCard(w.stores, SAM, {
      amount: 10_000, card: "2026-951", now: NOW,
    });
    // "throw": the base takes a lost answer on its record as made.
    await mergeCustomer(cutMoveAt(w.stores, path, "freeze", "throw"), SAM,
      PAT.email, { apply: true, by: "farmhand", env: cliEnv, now: NOW,
        mail: w.box.mail }).catch(() => null);
    assert.equal((await getLedger(w.stores, SAM))?.movingTo, PAT.email,
      "frozen toward Pat");
    assert.equal(w.stores.jobs.data.get(path)?.end ?? null, null,
      "the merge live");
    w.amount = AMOUNT;
    assert.equal((await asCustomer(w, { when: later(MINUTE) })).ok, true,
      "deleted");
    assert.ok(w.stores.jobs.data.get(path)?.end,
      "the merge ended through its own job");
    tombstoneAt(w.stores.customers, creditKey(SAM), "merge",
      "the move landed");
    await ends(w, "with the merge's money");
  });

  await t.test("frozen out of it by a rename job", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });
    const path = `job/rename/${keyOf()}`;

    await renameCustomer(cutMoveAt(w.stores, path, "freeze", "throw"),
      PAT.email, ROBIN.email, { apply: true, by: "farmhand", runner: "cli",
        env: cliEnv, now: NOW, mail: w.box.mail }).catch(() => null);
    assert.equal((await getLedger(w.stores, PAT.email))?.movingTo,
      ROBIN.email, "frozen toward Robin");
    const answer = await asCustomer(w, { when: later(MINUTE) });
    const followed = () => recordOf(w.stores, ROBIN.email)?.end;

    // The followed deletion's answer (criterion 29): done when it
    // finished in the same request, otherwise James's final message.
    if (followed()?.status === "done") {
      assert.equal(answer.ok, true, "deleted");
    } else {
      assert.equal(answer.message, FINAL, "the final message");
    }
    assert.equal(w.stores.jobs.data.get(path)?.end?.status, "done",
      "the rename finished through its own job");
    for (const hours of [1, 2, 3, 5, 8]) {
      if (followed()) break;
      await jobsAt(w, later(hours * HOUR + MINUTE));
    }
    // The deletion follows the account to Robin's address and deletes
    // it there (criterion 29).
    await followedTo(w, "after the rename landed", { from: PAT.email,
      to: ROBIN.email, by: "customer", amount: AMOUNT });
    gone(w, "after the rename landed", { by: "rename" });
    holdsNone(stored(w.stores), { emails: [ROBIN.email] },
      "the stores, after the follow");
  });
});

test("19. A closed ledger with no deletion record is adopted and finished " +
  "by the jobs, `email` treated as started when any of its cards exists.",
async (t) => {
  await t.test("no card yet: finished", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await closeLedger(w.stores, PAT.email, { now: NOW });
    await jobsAt(w, later(CLOSED_MS + MINUTE));
    assert.equal(recordOf(w.stores)?.end?.status, "done",
      "finished by the deletion job");
    await ends(w, "finished");
  });

  await t.test("a card made: its email treated as started", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await asCustomer(w, { mail: taking(w) });

    const emailed = codesTo(w);
    const sent = mailTo(w).length;

    assert.equal(emailed.length, 1, "its email went");
    // As before the base: the closed ledger and no deletion record.
    w.stores.jobs.data.delete(pathOf());
    await jobsAt(w, later(CLOSED_MS + 2 * MINUTE), { env: ROTATED });
    assert.equal(recordOf(w.stores)?.parked?.reason, "secret-changed");
    assert.equal(mailTo(w).length, sent, "no new code sent");
    assert.ok(await findByCode(w.stores, emailed[0]),
      "the emailed code still works");
  });
});

test("20. No record, log line or alert of the job holds an address or a " +
  "code.", async (t) => {
  const lines = logsOf(t);
  const w = await world(t, { amount: AMOUNT });

  w.stores.jobs = watched(w.stores.jobs);
  // Parked for its secret, passed by the farm, its email lost, parked for
  // a changed secret, and passed with the secret set back.
  await ask(w, { env: NO_SECRET });
  await asFarm(w, { mail: taking(w), resume: true, when: later(10 * MINUTE) });
  await jobsAt(w, later(HOUR + MINUTE), { env: ROTATED });
  w.time(later(2 * HOUR));
  await jobsCli(w, "resume", ["deletion", keyOf()], {
    when: later(2 * HOUR), envOf: cliEnv,
  });

  const codes = codesTo(w);
  const writes = w.stores.jobs.writes.filter((x) => x.key === pathOf());
  const alerts = w.box.sent.filter((m) => /^Site alert: job\.deletion\./
    .test(String(m.subject)));
  const values = { emails: [PAT.email], codes };

  assert.ok(codes.length > 0, "its codes were emailed");
  assert.ok(writes.length > 0, "the job's record was written");
  assert.ok(alerts.length >= 2, "and its parks alerted");
  holdsNone(JSON.stringify(writes), values, "the job's record");
  holdsNone(lines.join("\n"), values, "the log");
  holdsNone(alerts.map(textOf).join("\n"), values, "the alerts");
});

// No wording for choice H's email is approved yet: James gives it (Open
// choices, H). Set it here, as { subject, text }, once he has.
const APPROVED = null;

test("21. A customer's deletion with no gift card money, finished by a " +
  "run after the first, sends one deletion email, and one finished by the " +
  "first run or by the farm sends none.", async (t) => {
  const jobsLater = (w) => jobsAt(w, later(HOUR + MINUTE), { env: SANDBOX });
  const askAgain = (w) => asCustomer(w, {
    env: SANDBOX, when: later(20 * MINUTE),
  });
  const farmAgain = (w) => asFarm(w, {
    env: SANDBOX, when: later(20 * MINUTE),
  });
  const cases = {
    "finished by the jobs": { first: asCustomer, then: jobsLater,
      letters: 1 },
    "finished by Pat asking again": { first: asCustomer, then: askAgain,
      letters: 1 },
    "finished by the farm's rerun": { first: asCustomer, then: farmAgain,
      letters: 1 },
    "finished by the first run": { first: asCustomer, up: true, letters: 0 },
    "the farm's, finished by the jobs": { first: asFarm, then: jobsLater,
      letters: 0 },
  };
  const deletionEmails = [];

  for (const [what, { first, then, up, letters }] of Object.entries(cases)) {
    await t.test(what, async (s) => {
      quiet(s);

      let down = !up;

      squareBehind(s, () => down);

      const w = await world(s, {
        orders: [patOrder("NFF-2610-DONE", { profile: PROFILE })],
      });

      await first(w, { env: SANDBOX });
      down = false;
      if (then) await then(w);
      gone(w, what);
      assert.equal(lettersTo(w), letters,
        `${letters ? "one deletion email" : "no email"}`);
      assert.equal(mailTo(w).length > 0, letters > 0,
        "to the deleted address");
      deletionEmails.push(...mailTo(w));
    });
  }

  await t.test("its wording", {
    todo: "wording awaits James (choice H)",
  }, () => {
    assert.ok(APPROVED, "choice H's wording approved");
    for (const m of deletionEmails) {
      assert.equal(m.subject, APPROVED.subject);
      assert.ok(textOf(m).includes(APPROVED.text));
    }
  });
});
