// Round 2 criteria tests for the gift card send on the job base (pull
// request #1072, Move the gift card send onto the job base), from its
// security and QA reviews. One test per criterion, named for it, each
// written from the criterion and not from how a fix might be built.
//
// The seams, beyond the criteria's words:
// - A park's alert is mailed to DEV_NOTIFICATIONS_EMAIL as "Site alert:
//   <kind>", and its guide entry is `guideFor(kind)` of
//   lib/job-guide.mjs, with an `action` and numbered `steps`.
// - `sendCardJob(stores, number, via, { now })` runs a send with `now`
//   as the business clock, as payment does under the staging toolbar's
//   offset. `runJobs` takes the business clock as `now` and real time
//   as `realNow`.

import assert from "node:assert/strict";
import { test } from "node:test";

import { guideFor } from "../netlify/functions/lib/job-guide.mjs";
import { swapCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { sendCardJob } from "../netlify/functions/lib/giftcard-send.mjs";
import {
  getCard, issueCard, reissueCode,
} from "../netlify/functions/lib/giftcards.mjs";
import { resumeStalled } from "../netlify/functions/lib/job-base.mjs";
import { JOBS, runJobs } from "../netlify/functions/lib/jobs.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { fulfillOrder } from "../netlify/functions/lib/admin.mjs";
import {
  PICKUP, TODAY, at, body, cardLines, emailed, env, item, outbox, paid, to,
} from "./giftcard-world.mjs";
import { alertsOf, quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, DAY_OF, INBOX, LEE, MESSAGE, NO_SECRET, ROTATED, account,
  alertsFrom, cliEnv, countsOf, failsCards, farm, forget, isCard, jobsAt,
  jobsCli, kindOf, mailsOf, recordOf, refund, shop, takesCards, textOf,
} from "./job-cardsend-kit.mjs";
import { gate } from "./job-toy.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BEA = { name: "Bea Buyer", email: "bea.giver@example.com" };

// The gift card emails to `email`.
const cardsTo = (box, email) => to(box.sent, email).filter(isCard);

// Whether `value` holds any of these, case aside.
const holdsAny = (value, words) => {
  const text = JSON.stringify(value ?? null).toLowerCase();

  return words.filter((word) => text.includes(word.toLowerCase()));
};

test("1. A paid card is never left unsent with nobody told: a send that " +
  "finds no address parks, and the farm is alerted once, with a guide " +
  "entry that says what to do.", async (t) => {
  quiet(t);

  const w = await shop();

  // Its address gone, as a scrub before its day leaves it.
  await swapCard(w.stores, w.number, (stored) => ({
    ...stored, recipient: null, buyer: null,
  }));

  const from = w.box.sent.length;

  for (const when of [AT_EIGHT, at(DAY_OF, 9), at(DAY_OF, 12)]) {
    await jobsAt(w, when);
  }

  const alerts = alertsFrom(w, from);

  assert.equal(mailsOf(w).length, 0, "nothing sent");
  assert.ok(recordOf(w.stores, w.number)?.parked,
    "the send parks, rather than ending refused with a log line");
  assert.equal(alerts.length, 1,
    `the farm alerted once (${alerts.map(kindOf).join(", ") || "none"})`);

  const guide = guideFor(kindOf(alerts[0]));

  assert.ok(guide, `a guide entry for ${kindOf(alerts[0])}`);
  assert.ok(guide.action && (guide.steps || []).length > 0,
    "which says what to do");
});

// Bea's card, issued by the farm by email with only a buyer, so it goes
// to her own address, and her account deleted before its day.
const buyerOnly = async () => {
  const stores = testStores();
  const box = outbox();

  await account(stores, BEA);

  const { card } = await issueCard(stores, {
    amount: 5_000, by: "email", status: "pending", deliverOn: DAY_OF,
    origin: "farm", buyer: BEA, message: MESSAGE, now: at(TODAY, 9),
  });

  await forget(stores, BEA.email, { when: at(TODAY, 12), mail: box.mail });

  return { stores, box, number: card.number };
};

test("2. Deleting an account never strands a card still to be sent: a " +
  "card the farm issued by email with only a buyer still goes to the " +
  "deleted buyer's address on its day.", async (t) => {
  quiet(t);

  const w = await buyerOnly();

  await jobsAt(w, AT_EIGHT);
  await jobsAt(w, at(DAY_OF, 9));
  assert.equal(cardsTo(w.box, BEA.email).length, 1,
    "the card went to its address, once");

  const card = await getCard(w.stores, w.number);

  assert.ok(card.delivery, "and is marked sent");
});

test("3. Once that card has gone, nothing of the deleted buyer is left " +
  "on it: not the address, not a name, not the message.", async (t) => {
  quiet(t);

  const w = await buyerOnly();

  await jobsAt(w, AT_EIGHT);
  assert.equal(cardsTo(w.box, BEA.email).length, 1, "the card went");

  for (const when of [null, at(DAY_OF, 9)]) {
    if (when) await jobsAt(w, when);
    assert.deepEqual(holdsAny(await getCard(w.stores, w.number),
      [BEA.email, BEA.name, MESSAGE]), [],
    when ? "nor after the next jobs run" : "nothing left once it went");
  }
});

// --- 4 and 5: a card voided before its email goes ----------------------

// The ways a card's send is left unfinished: each -> the world, the
// card's send not done and the card not sent.
const LEFT = {
  // The email failed once: the record counts a try.
  failed: async () => {
    const w = await shop();

    await jobsAt(w, AT_EIGHT, { mail: failsCards(w.box) });

    return w;
  },
  // Failed on every run until the job parks `tries`.
  tries: async () => {
    const w = await shop();

    for (let i = 0; i < 6; i += 1) {
      await jobsAt(w, at(DAY_OF, 8, 5 + i * 15),
        { mail: failsCards(w.box) });
    }

    return w;
  },
  // The email went and its answer was lost, then the secret changed.
  "secret-changed": async () => {
    const w = await shop();

    await jobsAt(w, AT_EIGHT, { mail: takesCards(w.box) });
    await jobsAt(w, at(DAY_OF, 9), { env: ROTATED });

    return w;
  },
  // A send begun before the base: a new code set, no record.
  "maybe-sent": async () => {
    const w = await shop();

    await reissueCode(w.stores, w.number, { now: at(DAY_OF, 8) });
    await jobsAt(w, AT_EIGHT);

    return w;
  },
  "no-secret": async () => {
    const w = await shop();

    await jobsAt(w, AT_EIGHT, { env: NO_SECRET });

    return w;
  },
};

const VOID_AT = at(DAY_OF, 10, 30);
const LATER = at(DAY_OF, 11);

// The ways the send is then asked to go on.
const PATHS = {
  "the next jobs run": (w) => jobsAt(w, LATER),
  "the sweep": (w) => resumeStalled(w.stores, JOBS, {
    clock: () => LATER, now: () => LATER, by: "jobs", env: cliEnv,
    mail: w.box.mail,
  }),
  "bin/nff jobs resume giftcard-send <n>": (w, envOf = cliEnv) =>
    jobsCli(w, "resume", ["giftcard-send", w.number],
      { when: LATER, envOf }),
  "bin/nff giftcards send <n> --resume": (w, envOf = cliEnv) =>
    farm(w, "send", [w.number], { flags: { resume: true }, when: LATER,
      envOf }),
};

// Each case of criterion 4: [what, how it was left, the path, env].
const VOID_CASES = [
  ["after a failed email", "failed", "the next jobs run"],
  ["after a failed email", "failed", "the sweep"],
  ["after a failed email", "failed", "bin/nff jobs resume giftcard-send <n>"],
  ["after a failed email", "failed", "bin/nff giftcards send <n> --resume"],
  ...["tries", "secret-changed", "maybe-sent", "no-secret"].flatMap((park) =>
    ["bin/nff jobs resume giftcard-send <n>",
      "bin/nff giftcards send <n> --resume"].map((path) => [
      `parked ${park}`, park, path,
      park === "secret-changed" && path.includes("giftcards") ? ROTATED
        : cliEnv,
    ])),
];

test("4. A card voided before its email goes is never emailed, by any " +
  "path: the job ends and the card stays void.", async (t) => {
  quiet(t);

  for (const [what, left, path, envOf = cliEnv] of VOID_CASES) {
    await t.test(`${what}, then ${path}`, async () => {
      const w = await LEFT[left]();

      assert.ok(!(await getCard(w.stores, w.number)).delivery,
        "set up: not yet sent");
      if (left !== "failed") {
        assert.equal(recordOf(w.stores, w.number)?.parked?.reason, left,
          `set up: parked ${left}`);
      }

      const before = mailsOf(w).length;

      await refund(w, VOID_AT);
      await PATHS[path](w, envOf);
      await jobsAt(w, at(DAY_OF, 12));

      const record = recordOf(w.stores, w.number);

      assert.equal(mailsOf(w).length, before, "never emailed after the void");
      assert.equal((await getCard(w.stores, w.number)).status, "void",
        "the card stays void");
      assert.ok(!record || record.end,
        `the job ends (${record?.parked?.reason || "not parked"})`);
    });
  }
});

test("5. `bin/nff giftcards send <n> --resume` on a void card says the " +
  "card is void and was not sent, and never tells the farm to run the " +
  "same command again.", async (t) => {
  quiet(t);

  for (const left of ["failed", "secret-changed", "maybe-sent"]) {
    await t.test(`left ${left}`, async () => {
      const w = await LEFT[left]();

      await refund(w, VOID_AT);

      const { text } = await farm(w, "send", [w.number], {
        flags: { resume: true }, when: LATER,
        envOf: left === "secret-changed" ? ROTATED : cliEnv,
      });

      assert.match(text, /\bvoid/i, `says the card is void: ${text}`);
      assert.match(text,
        /\b(?:not|wasn't|was not|isn't|never) (?:been )?sent|nothing was sent/i,
        `says it was not sent: ${text}`);
      assert.doesNotMatch(text, /same command again/i,
        `never asks for the same command again: ${text}`);
    });
  }
});

test("6. What the `no-secret` guide says about the count is true for " +
  "every caller: at payment the card is counted before the send parks, " +
  "so the guide does not say nothing was counted.", async (t) => {
  quiet(t);

  const kept = env.GIFT_CARD_CODE_SECRET;
  let w;

  delete env.GIFT_CARD_CODE_SECRET;
  try {
    w = await shop({ on: null, when: at(TODAY, 10) });
  } finally {
    env.GIFT_CARD_CODE_SECRET = kept;
  }

  assert.equal(recordOf(w.stores, w.number)?.parked?.reason, "no-secret",
    "the send at payment parks");
  assert.equal(await countsOf(w), 1, "after the card was counted");

  // Any words saying the card was not counted.
  const NONE = new RegExp([
    "nothing (?:was |is |has been )?counted", "counted nothing",
    "(?:was|is|has) not (?:been )?counted", "(?:wasn't|isn't|nor) counted",
  ].join("|"), "i");
  const guide = guideFor("job.giftcard-send.no-secret");
  const words = [guide.means, guide.action, ...(guide.steps || [])]
    .join("\n");

  assert.doesNotMatch(words, NONE, "the guide never says nothing was counted");
  for (const alert of alertsOf(w.box.sent, "job.giftcard-send.no-secret")) {
    assert.doesNotMatch(textOf(alert), NONE, "nor does its alert");
  }
});

test("7. One jobs run tries a card's email at most once: a card whose " +
  "email failed in the run's sweep is not tried again by its due sends, " +
  "and the reverse.", async (t) => {
  quiet(t);

  const w = await shop();
  const tries = [];
  let run = 0;
  const mail = async (m) => {
    if (isCard(m)) {
      tries[run] = (tries[run] || 0) + 1;
      throw new Error("Resend answered 500.");
    }

    return w.box.mail(m);
  };

  for (const when of [AT_EIGHT, at(DAY_OF, 8, 20), at(DAY_OF, 8, 35)]) {
    await jobsAt(w, when, { mail });
    run += 1;
  }
  assert.equal(tries[0], 1, "the first run tries it once");
  for (const [i, n] of tries.entries()) {
    assert.ok((n || 0) <= 1, `run ${i + 1} tried it ${n} times`);
  }
});

test("8. A lease on a card send is measured in real time: a moved " +
  "business clock neither shortens nor extends one.", async (t) => {
  quiet(t);

  // The business clock two months behind real time. A send holding its
  // claim is never taken over by a jobs run on real time.
  await t.test("a clock behind does not shorten it", async () => {
    const w = await shop();
    const g = gate();
    const slow = async (m) => {
      if (isCard(m)) await g.wait();

      return w.box.mail(m);
    };
    const first = sendCardJob(w.stores, w.number, "order", {
      env: cliEnv, mail: slow, now: at(DAY_OF, 9),
    });

    await g.arrived;
    await runJobs(w.stores, { now: at(DAY_OF, 9, 1), realNow: new Date(),
      env: cliEnv, mail: w.box.mail, square: recordedSquare });
    g.free();

    const ended = await first;

    assert.equal(mailsOf(w).length, 1,
      "one email: the jobs run took over no live claim");
    assert.equal(ended.status, "done", "the run holding it finished");
  });

  // The business clock a month ahead. A send that died holding its
  // claim is taken over by the jobs' sweep, on real time, once its real
  // lease has run out. (The run's own due sends read the business
  // clock, so the sweep alone shows the lease.)
  await t.test("a clock ahead does not extend it", async () => {
    const w = await shop();
    const g = gate();
    const lost = [];
    const dies = async (m) => {
      if (isCard(m)) await g.wait();
      lost.push(m);

      return { id: "lost", driver: "test" };
    };
    const ahead = new Date(Date.now() + 30 * DAY);
    const dead = sendCardJob(w.stores, w.number, "order", {
      env: cliEnv, mail: dies, now: ahead,
    });

    await g.arrived;

    const real = Date.now() + 5 * MINUTE;

    await resumeStalled(w.stores, JOBS, {
      clock: () => new Date(real), now: () => new Date(real + 30 * DAY),
      by: "jobs", env: cliEnv, mail: w.box.mail,
    });
    assert.equal(mailsOf(w).length, 1,
      "the sweep, five real minutes on, took it over and sent it");
    g.free();
    await dead;
  });
});

// Lee's card with a message, bought on an account Lee then deletes.
// `sent`: the card goes at payment, before the deletion. Otherwise it
// is bought with a chicken picked up the next day, so the order is
// fulfilled, and the account can be deleted, before the card's day.
const leesCard = async ({ sent }) => {
  const stores = testStores();

  await account(stores, { name: "Lee Example", email: LEE });
  if (sent) return shop({ stores, on: null, message: MESSAGE });

  const box = outbox();
  const order = await paid(stores, body(
    [item(), emailed(10, { on: DAY_OF, message: MESSAGE })], 4_000,
    { fulfilment: PICKUP, customer: { email: LEE } },
  ), { mail: box.mail });

  await fulfillOrder(stores, order.id, { now: at(PICKUP.date, 11),
    env: cliEnv, mail: box.mail, square: recordedSquare });

  return { stores, box, order, number: cardLines(order)[0].card };
};

const lineOf = async (w) => {
  const [line] = cardLines(await getOrder(w.stores, w.order.id));

  return line.giftCard;
};

const PEOPLE = [MESSAGE, "Robin Example", INBOX];

test("9. After a card bought by a since-deleted account has gone, the " +
  "order's gift card line holds none of the buyer's gift message and " +
  "none of the recipient's name or address. Until the card goes, the " +
  "order keeps what the send needs.", async (t) => {
  quiet(t);

  await t.test("deleted before the card's day", async () => {
    const w = await leesCard({ sent: false });

    assert.equal((await getOrder(w.stores, w.order.id)).status,
      "fulfilled", "set up: the order picked up");
    assert.equal((await forget(w.stores, LEE, { when: at(PICKUP.date, 12),
      mail: w.box.mail })).ok, true, "the account deleted");
    await jobsAt(w, AT_EIGHT);
    assert.equal(mailsOf(w).length, 1, "the card still went on its day");
    await jobsAt(w, at(DAY_OF, 9));
    assert.deepEqual(holdsAny(await lineOf(w), PEOPLE), [],
      "the order's line holds none of them once it has gone");
  });

  await t.test("deleted after the card went", async () => {
    const w = await leesCard({ sent: true });

    assert.equal(mailsOf(w).length, 1, "the card went at payment");
    assert.equal((await forget(w.stores, LEE, { when: at(TODAY, 12),
      mail: w.box.mail })).ok, true, "the account deleted");
    assert.deepEqual(holdsAny(await lineOf(w), PEOPLE), [],
      "the deletion clears them");
  });
});
