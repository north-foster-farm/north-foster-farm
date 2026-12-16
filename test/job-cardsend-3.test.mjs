// Round 3 criteria tests for the gift card send on the job base (pull
// request #1072, Move the gift card send onto the job base), from
// security's second look at `bin/nff giftcards send <n> --to <email>`
// and a recipient's deletion. One test per criterion, named for it,
// each written from the criterion and not from how a fix might be
// built. Then three tests of round 2's criteria (test/job-cardsend-2
// .test.mjs, by number), for the ways QA's mutants found them loose.
//
// The seams, beyond the criteria's words:
// - The production confirmation is bin/confirm.mjs `confirmed`, wired
//   into `giftcardsCommand` as bin/nff wires it: the command, the
//   context and the flags, and `ask(question)` resolving the typed
//   line.
// - A log line is one JSON object written to the console.

import assert from "node:assert/strict";
import { test } from "node:test";
import { userInfo } from "node:os";

import { confirmed } from "../bin/confirm.mjs";
import { giftcardsCommand } from "../bin/giftcards.mjs";
import {
  cardKey, getCard, swapCard,
} from "../netlify/functions/lib/giftcard-records.mjs";
import { resumeStalled } from "../netlify/functions/lib/job-base.mjs";
import { JOBS } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { TODAY, at, cardLines, to } from "./giftcard-world.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, DAY_OF, INBOX, LEE, MESSAGE, account, cliEnv, farm, forget,
  isCard, jobsAt, mailsOf, recordOf, refund, shop,
} from "./job-cardsend-kit.mjs";
import { gate } from "./job-toy.mjs";

const MINUTE = 60_000;
// The address the farm gives, its parts long enough that a mask shows.
const NEW = "robin.elsewhere@example.org";
const ROBIN = { name: "Robin Example", email: INBOX };

// The card's stored record, as its bytes.
const bytesOf = async (w) => JSON.stringify(
  await w.stores.orders.get(cardKey(w.number)) ?? null);

// Whether `value` holds any of these, case aside. -> those it holds
const holdsAny = (value, words) => {
  const text = JSON.stringify(value ?? null).toLowerCase();

  return words.filter((word) => text.includes(word.toLowerCase()));
};

// Lee's card with its address gone, parked `no-address` by the jobs on
// its day: the card the farm gives an address to.
const noAddress = async () => {
  const w = await shop();

  await swapCard(w.stores, w.number, (stored) => ({
    ...stored, recipient: null, buyer: null,
  }));
  await jobsAt(w, AT_EIGHT);

  return w;
};

// --- 1: --to only on a card waiting for an address ----------------------

// Each kind of card that is not waiting for an address, and the time
// the farm runs the command. -> { w, when }
const NOT_WAITING = {
  "an address, due today": async () => ({
    w: await shop(), when: at(DAY_OF, 7),
  }),
  "an address, due on a later day": async () => ({
    w: await shop(), when: at(TODAY, 12),
  }),
  "an address, held by its inbox's count": async () => ({
    w: await shop({ before: 5, on: null }), when: at(TODAY, 12),
  }),
  "an address, and --to the same address": async () => ({
    w: await shop(), when: at(TODAY, 12), address: INBOX,
  }),
  "sent": async () => ({
    w: await shop({ on: null }), when: at(TODAY, 12),
  }),
  "void": async () => {
    const w = await shop();

    await refund(w, at(TODAY, 11));

    return { w, when: at(TODAY, 12) };
  },
};

const SET_UP = {
  "an address, held by its inbox's count": async (w) => {
    assert.ok((await getCard(w.stores, w.number)).held, "set up: held");
  },
  "sent": async (w) => {
    assert.ok((await getCard(w.stores, w.number)).delivery, "set up: sent");
  },
  "void": async (w) => {
    assert.equal((await getCard(w.stores, w.number)).status, "void",
      "set up: void");
  },
};

test("1. `--to` gives an address only to a card that has none and is " +
  "waiting for one. On a card that already has an address (due today, " +
  "due on a later day, or held), a sent card, and a void card, `--to` " +
  "is refused: the card's record is byte for byte unchanged, nothing is " +
  "emailed, and the command says why in a sentence that names the " +
  "card.", async (t) => {
  quiet(t);

  for (const [kind, make] of Object.entries(NOT_WAITING)) {
    await t.test(kind, async () => {
      const { w, when, address = NEW } = await make();

      await SET_UP[kind]?.(w);

      const before = await bytesOf(w);
      const sent = w.box.sent.length;
      const { text, failed } = await farm(w, "send", [w.number],
        { flags: { to: address }, when });

      assert.equal(failed, true, `refused: ${text}`);
      assert.equal(await bytesOf(w), before, "the card's record unchanged");
      assert.equal(w.box.sent.length, sent, "nothing emailed");
      assert.match(text, new RegExp(`[A-Z][^\\n]*${w.number}[^\\n]*\\.`),
        `a sentence that names the card: ${text}`);
      assert.doesNotMatch(text, /^Sent gift card/m, `not sent: ${text}`);
    });
  }
});

test("2. On production, `giftcards send --to` asks the farm to confirm " +
  "before it writes, naming the card and the address with the address " +
  "masked (first three and last three characters of each part), as the " +
  "CLI's other record-changing commands do. Declined, nothing changes.",
async (t) => {
  quiet(t);

  const w = await noAddress();

  assert.equal(recordOf(w.stores, w.number)?.parked?.reason, "no-address",
    "set up: parked for an address");

  const before = await bytesOf(w);
  const job = JSON.stringify(recordOf(w.stores, w.number));
  const sent = w.box.sent.length;
  const questions = [];
  const flags = { to: NEW, resume: true };

  await giftcardsCommand("send", [w.number], {
    stores: w.stores, flags, out: () => {}, env: cliEnv, mail: w.box.mail,
    now: at(DAY_OF, 10),
    confirm: (command) => confirmed(command, {
      context: "production", flags, say: () => {},
      ask: async (question) => {
        questions.push(question);

        return "no";
      },
    }),
  }).catch(() => null);

  assert.equal(questions.length, 1, "the farm is asked, once");

  const [question] = questions;

  assert.ok(question.includes(w.number), `names the card: ${question}`);
  assert.ok(question.includes(maskEmail(NEW)),
    `names the address, masked: ${question}`);
  assert.ok(!question.toLowerCase().includes(NEW),
    `never the address itself: ${question}`);
  assert.equal(await bytesOf(w), before, "declined: the card unchanged");
  assert.equal(JSON.stringify(recordOf(w.stores, w.number)), job,
    "declined: its send unchanged");
  assert.equal(w.box.sent.length, sent, "declined: nothing emailed");
});

// The log lines that parse as JSON objects.
const parsed = (lines) => lines.flatMap((line) => {
  try {
    const value = JSON.parse(line);

    return value && typeof value === "object" ? [value] : [];
  } catch {
    return [];
  }
});

test("3. A `--to` that does write is logged once, with who acted, the " +
  "card, and the address before and after, both masked.", async (t) => {
  const lines = logsOf(t);
  const w = await noAddress();
  const from = lines.length;
  const { text, failed } = await farm(w, "send", [w.number],
    { flags: { to: NEW, resume: true } });

  assert.equal(failed, false, `set up: the card sent: ${text}`);
  assert.equal(to(w.box.sent, NEW).filter(isCard).length, 1,
    "set up: to the address given");

  const mine = lines.slice(from);
  const written = parsed(mine).filter((l) => l.card === w.number
    && "before" in l && "after" in l
    && JSON.stringify(l.after).includes(maskEmail(NEW)));

  assert.equal(written.length, 1, "one line for the address it wrote");

  const [line] = written;

  assert.ok([userInfo().username, "farmhand"].includes(line.by),
    `who acted: ${line.by}`);
  assert.ok(!JSON.stringify(line.before).includes("@")
    || JSON.stringify(line.before).includes("*"),
  "the address before, masked or none");
  assert.deepEqual(mine.filter((l) => l.toLowerCase().includes(NEW)), [],
    "no line holds the address itself");
});

// --- 4 and 5: the recipient's account deleted ---------------------------

// The buyer's order, its card line's recipient left out, and its
// history, which a change may add to.
const restOf = (order) => ({
  ...order, history: undefined, updatedAt: undefined,
  lines: order.lines.map((line) => (line.giftCard ? {
    ...line, giftCard: { ...line.giftCard, to: undefined, email: undefined },
  } : line)),
});

const lineOf = async (w) => cardLines(await getOrder(w.stores, w.order.id))[0]
  .giftCard;

test("4. When a recipient's account is deleted after their card has " +
  "gone, the buyer's order no longer holds that recipient's name or " +
  "address on its gift card line. The rest of the buyer's order is " +
  "untouched, and the buyer's own message stays.", async (t) => {
  quiet(t);

  const w = await shop({ on: null, message: MESSAGE });

  await account(w.stores, ROBIN);
  assert.equal(mailsOf(w).length, 1, "set up: the card went at payment");

  const before = await getOrder(w.stores, w.order.id);

  assert.equal((await forget(w.stores, INBOX, { when: at(TODAY, 12),
    mail: w.box.mail })).ok, true, "the recipient's account deleted");

  const after = await getOrder(w.stores, w.order.id);
  const line = await lineOf(w);

  assert.deepEqual(holdsAny(line, [ROBIN.name, INBOX]), [],
    "the line holds neither the recipient's name nor address");
  assert.equal(line.message, MESSAGE, "the buyer's message stays");
  assert.equal(after.customer?.email, LEE, "the buyer's order is still Lee's");
  assert.deepEqual(restOf(after), restOf(before),
    "the rest of the order untouched");
});

test("5. A recipient deleted while their card is still to be sent: the " +
  "order line keeps what the send needs until the card goes, then " +
  "holds neither the name nor the address.", async (t) => {
  quiet(t);

  const w = await shop();

  await account(w.stores, ROBIN);
  assert.equal((await forget(w.stores, INBOX, { when: at(TODAY, 12),
    mail: w.box.mail })).ok, true, "the recipient's account deleted");
  assert.equal((await lineOf(w)).email, INBOX,
    "until the card goes, the line keeps its address");
  await jobsAt(w, AT_EIGHT);
  assert.equal(mailsOf(w).length, 1, "the card went on its day");
  await jobsAt(w, at(DAY_OF, 9));
  assert.deepEqual(holdsAny(await lineOf(w), [ROBIN.name, INBOX]), [],
    "once it has gone, the line holds neither");
});

// --- Round 2's criteria, where QA's mutants found them loose ----------

// The jobs store, with `then()` run once, after the first write that
// shows step `step` of a card's send done and the next not begun.
const afterStep = (store, step, next, then) => {
  let fired = false;
  const wrap = (method) => async (key, value, ...rest) => {
    const done = await store[method](key, value, ...rest);
    const steps = (value && value.steps) || {};

    if (!fired && steps[step]?.doneAt && !steps[next]) {
      fired = true;
      await then();
    }

    return done;
  };

  return { ...store, set: wrap("set"), create: wrap("create"),
    swap: wrap("swap") };
};

test("Round 2, 4. A card voided before its email goes is never emailed, " +
  "by any path: the job ends and the card stays void (voided after the " +
  "send began, before its code is set).", async (t) => {
  quiet(t);

  const w = await shop();
  let voided = false;

  w.stores.jobs = afterStep(w.stores.jobs, "count", "code", async () => {
    await refund(w, at(DAY_OF, 8, 6));
    voided = true;
  });
  await jobsAt(w, AT_EIGHT);
  assert.ok(voided, "set up: voided between the count and the code");
  await jobsAt(w, at(DAY_OF, 9));

  const record = recordOf(w.stores, w.number);

  assert.equal(mailsOf(w).length, 0, "never emailed");
  assert.equal((await getCard(w.stores, w.number)).status, "void",
    "the card stays void");
  assert.ok(record?.end,
    `the job ends (${JSON.stringify(record?.steps?.code || null)})`);
});

test("Round 2, 8. A lease on a card send is measured in real time: a " +
  "moved business clock neither shortens nor extends one (the jobs " +
  "run's own sends, on the run's real time).", async (t) => {
  quiet(t);

  // The jobs run told real time is the card's day, 8:05 AM, months
  // before the machine's clock. Its send dies holding its claim, and
  // the sweep five minutes on by that same real time takes it over.
  const w = await shop();
  const g = gate();
  const dies = async (m) => {
    if (isCard(m)) {
      await g.wait();

      return { id: "lost", driver: "test" };
    }

    return w.box.mail(m);
  };
  const dead = jobsAt(w, AT_EIGHT, { mail: dies });

  await g.arrived;

  const real = new Date(AT_EIGHT.getTime() + 5 * MINUTE);

  await resumeStalled(w.stores, JOBS, {
    clock: () => real, now: () => real, by: "jobs", env: cliEnv,
    mail: w.box.mail,
  });
  assert.equal(mailsOf(w).length, 1,
    "the sweep, five real minutes on, took it over and sent it");
  g.free();
  await dead;
});
