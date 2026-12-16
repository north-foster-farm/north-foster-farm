// Criteria tests for phase 2 of #1044 (Credit ledger: refund retries and
// cut-short moves after the gift card kind): a card's send on the base
// for resumable jobs, `giftcard-send` (docs/resumable-jobs.md, "A
// card's send, its count and its hold", and "Criteria tests by phase").
// One test per criterion, named for it. D19 and D21c come over from
// the #1044 criteria tests (lanes/ledger-followups) with their
// expectations as they were.
//
// Written from the document, before the job was built, by an agent that
// does not build it. What each test expects is the contract.
//
// The seam, beyond the document's words:
// - The job is `SEND` of lib/giftcard-send.mjs, its record
//   `job/giftcard-send/<number>` in the jobs store.
// - The card's email carries `idempotencyKey`, as every card email
//   does today.
// - The farm's `giftcards send` takes `--resume` as `flags.resume`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, test } from "node:test";

import { giftcardsCommand } from "../bin/giftcards.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { heldKey } from "../netlify/functions/lib/giftcard-held.mjs";
import { sentKey, takeSend } from "../netlify/functions/lib/giftcard-limit.mjs";
import {
  cardKey, openKey, swapCard,
} from "../netlify/functions/lib/giftcard-records.mjs";
import { deliverDue } from "../netlify/functions/lib/giftcard-send.mjs";
import {
  findByCode, getCard, issueCard, reissueCode,
} from "../netlify/functions/lib/giftcards.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { getOrder, saveCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  BUYER, DEV, TODAY, at, body, cardLines, codeOf, emailed, env, now, outbox,
  paid, to,
} from "./giftcard-world.mjs";
import { alertsOf, numbersIn, quiet } from "./giftcard-sales.mjs";
import { everyCut, faultyStore, watched } from "./job-kit.mjs";
import { gate } from "./job-toy.mjs";

const job = async () => {
  const { SEND } = await import("../netlify/functions/lib/giftcard-send.mjs");

  assert.ok(SEND, "lib/giftcard-send.mjs exports the job, SEND");

  return SEND;
};
const base = () => import("../netlify/functions/lib/job-base.mjs");

// D19's and D21c's world, as #1044's criteria tests have it.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ENV = {
  URL: "https://x", SQUARE_ENV: "fake", SITE_CONTEXT: "dev",
  MAIL_DRIVER: "log", DEV_NOTIFICATIONS_EMAIL: "dev@x.com",
};
const NOW = new Date("2026-12-12T15:00:00Z");
const SECRET = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const NEWS = { removeContact: async () => "removed" };
const PAT = { name: "Pat Example", email: "pat.deleting@example.com" };
const BEA = { name: "Bea Buyer", email: "bea.giver@example.com" };
const ROBIN = { name: "Robin Recipient", email: "robin.gets@example.com" };
const MESSAGE = "Happy holidays, love from the coop";
// A card's send day, and the jobs' run on it, after 8:00 AM there.
const SEND_DAY = "2026-12-20";
const ON_THE_DAY = new Date("2026-12-20T14:00:00Z");

// --- The world of the new tests ----------------------------------------

const INBOX = "robin@example.com";
const LEE = "lee@example.com";
// A card's day, two days on, and the next day.
const DAY_OF = "2026-10-08";
const TOMORROW = "2026-10-07";
const AT_EIGHT = at(DAY_OF, 8, 5);
const cliEnv = { ...env, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };
// Neither GIFT_CARD_CODE_SECRET nor MAINTENANCE_SECRET.
const NO_SECRET = Object.fromEntries(Object.entries(cliEnv)
  .filter(([name]) => !/SECRET$/.test(name)));
const ROTATED = { ...cliEnv, GIFT_CARD_CODE_SECRET: "another-secret" };

const pathOf = (number) => `job/giftcard-send/${number}`;
const recordOf = (stores, number) =>
  stores.jobs.data.get(pathOf(number)) || null;

// `n` cards emailed to the inbox, each on `on` (none: today), by `buyer`.
const cardsTo = (n, { on = null, buyer = null } = {}) => body(
  Array.from({ length: n }, () => emailed(10, on ? { on } : {})), n * 1000,
  { fulfilment: null, customer: buyer ? { email: buyer } : {} });

// Lee's order of one card to the inbox, on `on` (null: today), paid at
// `when`, after `before` cards to it went today at 9 AM. The jobs
// store is watched from the start. -> { stores, box, order, number }
const shop = async ({ before = 0, on = DAY_OF, when = now } = {}) => {
  const stores = testStores();
  const box = outbox();

  stores.jobs = watched(stores.jobs);
  if (before) await paid(stores, cardsTo(before), { mail: box.mail });

  const order = await paid(stores, cardsTo(1, { on, buyer: LEE }),
    { mail: box.mail, when });

  return { stores, box, order, number: cardLines(order)[0].card };
};

// The emails that carry card `number`, whatever their subject (a card
// with no buyer has its own).
const mailsOf = (w, number = w.number) => to(w.box.sent, INBOX)
  .filter((m) => numbersIn([m]).includes(number));

// The `via` of every version of the card's record the jobs store took.
const viasOf = (w, from = 0) => [...new Set(w.stores.jobs.writes.slice(from)
  .filter((x) => x.key === pathOf(w.number) && x.value?.terms)
  .map((x) => x.value.terms.via))];

// How many times the inbox's count holds the card.
const countsOf = async (w) => ((await w.stores.orders.get(sentKey(INBOX)))
  ?.sends || []).filter((s) => s.card === w.number).length;

// The order's moves to fulfilled, as its history keeps them.
const closesOf = async (w) => ((await getOrder(w.stores, w.order.id))
  .history || []).filter((h) => JSON.stringify(h).includes("fulfilled"))
  .length;

const jobsAt = (w, when, over = {}) => runJobs(w.stores, {
  now: when, realNow: when, env: cliEnv, mail: w.box.mail,
  square: recordedSquare, ...over,
});

// The farm's `bin/nff giftcards`, as it prints. -> its lines, one text
const farm = async (w, action, rest, {
  flags = {}, when = at(TODAY, 10), envOf = cliEnv,
} = {}) => {
  const lines = [];

  await giftcardsCommand(action, rest, {
    stores: w.stores, flags, out: (s) => lines.push(String(s)), env: envOf,
    mail: w.box.mail, now: when, by: "farmhand", confirm: async () => true,
  });

  return lines.join("\n");
};

const send = (w, number) => farm(w, "send", [number]);
const heldList = (w) => farm(w, "list", [], { flags: { held: true } });

// The farm's alerts of `kind`, and their text.
const told = (w, kind) => alertsOf(w.box.sent, kind);
const textOf = (m) => `${m.subject || ""}\n${m.text || ""}\n${m.html || ""}`;

const ROOT = new URL("../", import.meta.url);
const source = (path) => readFileSync(new URL(path, ROOT), "utf8");

// The farm's real commands: each `group action` bin/nff switches on,
// and each gift card action bin/giftcards.mjs prints in its usage.
const realCommands = () => new Set([
  ...[...source("bin/nff").matchAll(/case "([a-z-]+ [a-z-]+)"/g)]
    .map((m) => m[1]),
  ...[...source("bin/giftcards.mjs")
    .matchAll(/bin\/nff (giftcards [a-z-]+)/g)].map((m) => m[1]),
]);

// The text holds no full address of these and none of these codes.
const holdsNone = (text, { emails = [], codes = [] }, what) => {
  for (const email of emails) {
    assert.ok(!text.toLowerCase().includes(email.toLowerCase()),
      `${what} holds no full address (${maskEmail(email)})`);
  }
  for (const code of codes.filter(Boolean)) {
    const bare = String(code).replace(/[\s-]/g, "");

    assert.ok(!text.replace(/[\s-]/g, "").includes(bare),
      `${what} holds no code`);
  }
};

// A mail that takes the card's email and then fails, as a timeout does.
const takesCards = (box) => async (m) => {
  box.sent.push(m);
  if (/gift card/i.test(String(m.subject))) throw new Error("timed out");

  return { id: `m${box.sent.length}`, driver: "test" };
};

// --- Each caller, cut at every write -----------------------------------

// What each caller asks, in a world made for it: `setup` -> the world,
// and the run's input and options for everyCut.
const CALLERS = {
  due: { runner: "jobs", when: AT_EIGHT, shop: {} },
  order: { runner: "request", when: at(DAY_OF, 7), shop: {} },
  count: { runner: "request", when: at(DAY_OF, 7), shop: {} },
  farm: { runner: "cli", when: at(TODAY, 10), shop: { before: 5, on: null } },
};

const setupFor = (via) => async () => {
  const { runner, when, shop: over } = CALLERS[via];
  const w = await shop(over);

  return {
    ...w, input: { number: w.number, via },
    options: { clock: () => when, now: () => when, env: cliEnv,
      mail: w.box.mail, runner, by: via === "farm" ? "farmhand" : "jobs" },
  };
};

const checkFor = (via) => async (w, { cut, mode, ended }) => {
  const where = `${via}, cut at write ${cut} (${mode})`;
  const mails = mailsOf(w);
  const card = await getCard(w.stores, w.number);

  assert.equal(ended.status, "done", `${where}: done`);
  assert.equal(await countsOf(w), via === "farm" ? 0 : 1,
    `${where}: counted ${via === "farm" ? "never" : "once"}`);
  if (via === "count") {
    assert.equal(mails.length, 0, `${where}: the count sends nothing`);
    assert.ok(await w.stores.orders.get(openKey(w.number)),
      `${where}: still owed`);

    return;
  }

  const keys = new Set(mails.map((m) => m.idempotencyKey));
  const codes = new Set(mails.map(codeOf));

  assert.ok(mails.length > 0 && mails.every((m) => m.idempotencyKey),
    `${where}: sent under a key`);
  assert.equal(keys.size, 1, `${where}: one email`);
  assert.equal(codes.size, 1, `${where}: the same code under the key`);
  assert.equal((await findByCode(w.stores, [...codes][0]))?.number,
    w.number, `${where}: the code opens the card`);
  assert.ok(card.delivery && !card.held, `${where}: marked sent`);
  assert.equal(await w.stores.orders.get(openKey(w.number)), null,
    `${where}: its open mark gone`);
  assert.equal(await w.stores.orders.get(heldKey(w.number)), null,
    `${where}: listed as held no more`);
  assert.equal((await getOrder(w.stores, w.order.id)).status, "fulfilled",
    `${where}: its order closed`);
  assert.equal(await closesOf(w), 1, `${where}: once`);
};

// --- New criteria tests --------------------------------------------------

test("Each of the four callers runs the job with its `via` and its own " +
  "check: the jobs at 8 AM, payment at any hour, the farm on a held " +
  "card, and the count without a send.", async (t) => {
  quiet(t);

  await t.test("the jobs at 8 AM", async () => {
    const w = await shop();

    await jobsAt(w, at(DAY_OF, 7));
    assert.equal(mailsOf(w).length, 0, "not before 8 AM on its day");
    await jobsAt(w, AT_EIGHT);
    assert.equal(mailsOf(w).length, 1, "sent from 8 AM");
    assert.deepEqual(viasOf(w), ["due"], "the job, `via: due`");
  });

  await t.test("payment at any hour", async () => {
    const w = await shop({ on: null, when: at(TODAY, 6) });

    assert.equal(mailsOf(w).length, 1, "sent at 6 AM, as it was paid");
    assert.deepEqual(viasOf(w), ["count", "order"],
      "counted, then sent, by the job");
  });

  await t.test("the farm on a held card", async () => {
    const w = await shop({ before: 5, on: null });

    assert.equal(mailsOf(w).length, 0, "the sixth card is held");
    await jobsAt(w, at(TODAY, 10));
    assert.equal(mailsOf(w).length, 0, "the jobs leave it");

    const from = w.stores.jobs.writes.length;

    await send(w, w.number);
    assert.equal(mailsOf(w).length, 1, "the farm's send sends it");
    assert.deepEqual(viasOf(w, from), ["farm"], "the job, `via: farm`");
  });

  await t.test("the count without a send", async () => {
    const w = await shop({ before: 5, on: null });
    const counts = w.stores.jobs.writes.filter((x) =>
      x.key === pathOf(w.number) && x.value?.terms?.via === "count");

    assert.ok(counts.length > 0, "payment counted it by the job");
    assert.ok(counts.every((x) => !x.value.steps?.email),
      "and the count began no email");
    assert.equal(mailsOf(w).length, 0);
  });

  // The farm's send meets a send of the card another caller left
  // unfinished: it says it sent the card only when it did.
  await t.test("the farm's send says it sent only what it sent",
    async () => {
      const { runJob } = await base();
      const SEND = await job();
      const said = (w, when) => farm(w, "send", [w.number], { when })
        .catch((error) => String(error.message));
      const truthful = (w, text, where) => assert.ok(
        mailsOf(w).length > 0 || !/Sent gift card/.test(text),
        `${where}: "${text}" with no email sent`);
      // A run of `via` cut at write `cut` of the jobs store. -> whether
      // it reached that write
      const cutAt = async (w, via, cut, when) => {
        const jobs = w.stores.jobs;
        let hit = false;

        w.stores.jobs = faultyStore(jobs, (method, key, n) => {
          hit = hit || n === cut;

          return n === cut ? "throw" : null;
        });
        await runJob(w.stores, SEND, { number: w.number, via }, {
          clock: () => when, now: () => when, env: cliEnv,
          mail: w.box.mail, runner: "request", by: "site",
        }).catch(() => null);
        w.stores.jobs = jobs;

        return hit;
      };

      // The count at payment, cut once its claim is written.
      const counted = await shop();

      await cutAt(counted, "count", 2, at(DAY_OF, 7));
      truthful(counted, await said(counted, at(DAY_OF, 7, 10)),
        "a count cut after its claim");

      // A sixth card's send at payment, cut in its held branch.
      for (let cut = 1; cut <= 12; cut += 1) {
        const w = await shop({ before: 5, on: TOMORROW });

        if (!await cutAt(w, "order", cut, at(TOMORROW, 7))) break;
        truthful(w, await said(w, at(TOMORROW, 7, 10)),
          `held, cut at write ${cut}`);
      }
    });
});

test("Each caller, cut at every write and run again, ends with one " +
  "email, one count, the same code under the same key, and the order " +
  "closed once.", async (t) => {
  quiet(t);

  const SEND = await job();

  for (const via of Object.keys(CALLERS)) {
    await t.test(`via ${via}`, async () => {
      const writes = await everyCut(SEND, setupFor(via), checkFor(via));

      assert.ok(writes > 1, `${via}: the job writes`);
    });
  }

  // The open mark the send drops is the one the jobs finish a claim
  // by: a card whose claim's grant is still owed keeps it.
  await t.test("a claim's grant still owed lands after the send",
    async () => {
      const w = await shop();
      const { amount } = await getCard(w.stores, w.number);

      await swapCard(w.stores, w.number, (stored) => ({
        ...stored, status: "active",
        claimed: { email: LEE, at: at(TODAY, 12).toISOString(), amount },
      }));
      await farm(w, "send", [w.number], { when: at(DAY_OF, 9) });
      assert.equal(mailsOf(w).length, 1, "the farm's send sent it");
      await jobsAt(w, at(DAY_OF, 9, 30));
      assert.ok((await getCard(w.stores, w.number)).claimed?.grantedAt,
        "and the jobs then landed its grant");
    });
});

test("A held card's branch writes its four parts and alerts once.",
  async (t) => {
    quiet(t);

    const w = await shop({ before: 5, on: null });
    const card = await getCard(w.stores, w.number);
    const record = recordOf(w.stores, w.number);

    assert.ok(card.held?.at, "the card held");
    assert.equal(card.status, "active", "and active");
    assert.ok(await w.stores.orders.get(heldKey(w.number)), "listed");
    assert.equal(await w.stores.orders.get(openKey(w.number)), null,
      "its open mark gone");
    assert.equal(told(w, "giftcard.held").length, 1, "the farm told once");
    assert.match(await heldList(w), new RegExp(w.number),
      "giftcards list --held shows it");
    assert.equal(record?.end?.status, "done", "the job done");
    assert.equal(record?.state?.held, true, "with `state.held`");
    assert.equal(await (await base()).readJob(w.stores, "giftcard-send",
      w.number), null, "and no record left");

    // Cut at every write: held and listed at once, whatever the alert's
    // hour (the coordinator's ruling, 2026-12-15).
    const SEND = await job();
    const setup = async () => {
      const v = await shop({ before: 5, on: TOMORROW });
      const when = at(TOMORROW, 7);

      return { ...v, input: { number: v.number, via: "order" },
        options: { clock: () => when, now: () => when, env: cliEnv,
          mail: v.box.mail, runner: "request", by: "site" } };
    };
    const check = async (v, { cut, mode, ended }) => {
      const where = `cut at write ${cut} (${mode})`;

      assert.equal(ended.status, "done", where);
      assert.equal(ended.state?.held, true, `${where}: held`);
      assert.ok((await getCard(v.stores, v.number)).held, `${where}: marked`);
      assert.ok(await v.stores.orders.get(heldKey(v.number)),
        `${where}: listed`);
      assert.match(await heldList(v), new RegExp(v.number),
        `${where}: giftcards list --held shows it`);
      assert.equal(await v.stores.orders.get(openKey(v.number)), null,
        `${where}: unmarked`);
      assert.equal(mailsOf(v).length, 0, `${where}: no email`);
      assert.ok(told(v, "giftcard.held").length <= 1, `${where}: told once`);
    };

    await everyCut(SEND, setup, check);
  });

test("The legacy mid-send card parks `maybe-sent`, and `giftcards send " +
  "--resume` sends one new code.", async (t) => {
  quiet(t);

  // The new code `deliverDue` set before its email, then cut: `codes` at
  // two, no delivery noted, no job record.
  const w = await shop();
  const old = await reissueCode(w.stores, w.number, { now: at(DAY_OF, 8) });

  assert.equal((await getCard(w.stores, w.number)).codes, 2);
  await jobsAt(w, AT_EIGHT);
  assert.equal(mailsOf(w).length, 0, "no second code sent");
  assert.equal(recordOf(w.stores, w.number)?.parked?.reason, "maybe-sent");
  assert.equal(told(w, "job.giftcard-send.maybe-sent").length, 1,
    "the farm told");
  await jobsAt(w, at(DAY_OF, 10));
  assert.equal(mailsOf(w).length, 0, "the jobs leave it parked");

  await farm(w, "send", [w.number], { when: at(DAY_OF, 11) })
    .catch(() => null);
  assert.equal(mailsOf(w).length, 0, "a plain send parks again");
  assert.equal(recordOf(w.stores, w.number)?.parked?.reason, "maybe-sent");

  await farm(w, "send", [w.number], { flags: { resume: true },
    when: at(DAY_OF, 12) });

  const [mailed] = mailsOf(w);

  assert.equal(mailsOf(w).length, 1, "--resume sends one email");
  assert.equal((await findByCode(w.stores, codeOf(mailed)))?.number,
    w.number, "with a new code the card holds");
  assert.notEqual(codeOf(mailed), old.code, "not the code that may have gone");
  assert.equal((await findByCode(w.stores, old.code))?.number ?? null, null,
    "which no longer opens it");
  await jobsAt(w, at(DAY_OF, 14));
  assert.equal(mailsOf(w).length, 1, "and nothing more goes");
});

test("A site with no code secret parks `no-secret` and counts nothing.",
  async (t) => {
    quiet(t);

    const w = await shop();

    await jobsAt(w, AT_EIGHT, { env: NO_SECRET });
    assert.equal(mailsOf(w).length, 0, "nothing sent");
    assert.equal(recordOf(w.stores, w.number)?.parked?.reason, "no-secret");
    assert.equal(await countsOf(w), 0, "nothing counted");
    assert.equal(told(w, "job.giftcard-send.no-secret").length, 1,
      "the farm alerted");
    assert.ok(to(w.box.sent, DEV).length > 0);
    assert.ok((await getCard(w.stores, w.number)).deliverOn, "still owed");
  });

test("A changed code secret parks `secret-changed`, and the guide's " +
  "numbered steps send one new code.", async (t) => {
  quiet(t);

  const w = await shop();

  // The email went, and its answer was lost.
  await jobsAt(w, AT_EIGHT, { mail: takesCards(w.box) });

  const first = mailsOf(w);

  assert.equal(first.length, 1, "the email went");
  await jobsAt(w, at(DAY_OF, 9), { env: ROTATED });
  assert.equal(mailsOf(w).length, 1, "no code made under the new secret");
  assert.equal(recordOf(w.stores, w.number)?.parked?.reason,
    "secret-changed");

  const alerts = told(w, "job.giftcard-send.secret-changed");

  assert.equal(alerts.length, 1, "the farm told once");

  const text = textOf(alerts[0]);
  const step = (n) => new RegExp(`(?:^|[\\s>"(])${n}[.)]\\s+\\S`);
  const used = [...text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)]
    .map((m) => m[1]);
  const known = realCommands();

  assert.ok(text.includes(w.number), "the alert names the card");
  assert.ok(step(1).test(text) && step(2).test(text), "numbered steps");
  assert.ok(used.length > 0, "using bin/nff");
  for (const command of used) {
    assert.ok(known.has(command), `bin/nff ${command} is a real command`);
  }
  assert.match(text, /bin\/nff giftcards send[\s\S]*--resume/,
    "the way out: giftcards send --resume");
  holdsNone(text, { emails: [INBOX, LEE, BUYER], codes: first.map(codeOf) },
    "the alert");

  // The steps, followed: one new code, which the card holds.
  await farm(w, "send", [w.number], { flags: { resume: true },
    when: at(DAY_OF, 10), envOf: ROTATED });

  const mails = mailsOf(w);

  assert.equal(mails.length, 2, "one more email");
  assert.notEqual(mails[1].idempotencyKey, mails[0].idempotencyKey,
    "under a new key");
  assert.equal((await findByCode(w.stores, codeOf(mails[1])))?.number,
    w.number, "its code opens the card");
});

test("A send while another run holds the card steps back, and a rerun " +
  "after it changes nothing.", async (t) => {
  quiet(t);

  const { runJob } = await base();
  const SEND = await job();
  const w = await shop();
  const g = gate();
  const slow = async (m) => {
    if (/gift card/i.test(String(m.subject))) await g.wait();

    return w.box.mail(m);
  };
  const first = runJob(w.stores, SEND, { number: w.number, via: "due" }, {
    clock: () => AT_EIGHT, now: () => AT_EIGHT, env: cliEnv, mail: slow,
    runner: "jobs", by: "jobs",
  });

  await g.arrived;
  await jobsAt(w, new Date(AT_EIGHT.getTime() + 1_000));
  g.free();
  assert.equal((await first).status, "done");
  assert.equal(mailsOf(w).length, 1, "one email, from the run that held it");

  const card = JSON.stringify(await getCard(w.stores, w.number));

  await jobsAt(w, at(DAY_OF, 10));
  await jobsAt(w, at(DAY_OF, 14));
  await farm(w, "send", [w.number], { when: at(DAY_OF, 15) })
    .catch(() => null);
  assert.equal(mailsOf(w).length, 1, "nothing sent again");
  assert.equal(JSON.stringify(await getCard(w.stores, w.number)), card,
    "the card unchanged");
});

test("The gift message is cleared by the scrub once the card has gone, " +
  "for a buyer whose account was deleted.", async (t) => {
  quiet(t);

  const stores = testStores();
  const box = outbox();
  const w = { stores, box };

  await saveCustomer(stores, { email: BEA.email, firstName: "Bea",
    lastName: "Buyer", name: BEA.name });
  await createSession(stores, BEA.email, { now });

  const { card } = await issueCard(stores, {
    amount: 5_000, buyer: BEA, recipient: { name: "Robin", email: INBOX },
    message: MESSAGE, deliverOn: DAY_OF, origin: "site", now,
  });

  w.number = card.number;
  await forgetCustomer(stores, BEA.email, { apply: true, env: cliEnv,
    news: NEWS, now, mail: box.mail, by: "tester" });
  await jobsAt(w, AT_EIGHT);
  assert.equal(mailsOf(w).length, 1, "the card went");

  const stored = JSON.stringify(await getCard(stores, card.number));

  assert.ok(!stored.includes(MESSAGE), "its message cleared");
  assert.ok(!stored.toLowerCase().includes(BEA.email), "and the buyer");
});

test("Records written before the base are taken on: a held card and a " +
  "card counted at payment.", async (t) => {
  quiet(t);

  await t.test("a held card, no record: the farm's send", async () => {
    const v = await shop({ on: TOMORROW });

    // Held as step 4 left it, before the base.
    await swapCard(v.stores, v.number, (c) => ({ ...c, status: "active",
      held: { at: now.toISOString() } }));
    await v.stores.orders.set(heldKey(v.number), { at: now.toISOString() });
    await v.stores.orders.delete(openKey(v.number));
    await send(v, v.number);
    assert.equal(mailsOf(v).length, 1, "sent once");
    assert.equal(await v.stores.orders.get(heldKey(v.number)), null,
      "listed no more");
    assert.equal(await countsOf(v), 0, "counting nothing");
  });

  await t.test("a card counted, not sent: counted once", async () => {
    const w = await shop({ on: TOMORROW });
    const when = at(TOMORROW, 7);

    await takeSend(w.stores, INBOX, { card: w.number, now: when });
    assert.equal(await countsOf(w), 1);

    const { runJob } = await base();

    await runJob(w.stores, await job(), { number: w.number, via: "order" },
      { clock: () => when, now: () => when, env: cliEnv, mail: w.box.mail,
        runner: "request", by: "site" });
    assert.equal(mailsOf(w).length, 1, "sent");
    assert.equal(await countsOf(w), 1, "and counted no more");
  });
});

test("No code and no full address is in the job's record or its alerts.",
  async (t) => {
    quiet(t);

    const w = await shop();

    await jobsAt(w, AT_EIGHT, { mail: takesCards(w.box) });
    await jobsAt(w, at(DAY_OF, 9), { env: ROTATED });
    await farm(w, "send", [w.number], { flags: { resume: true },
      when: at(DAY_OF, 10), envOf: ROTATED }).catch(() => null);

    const codes = mailsOf(w).map(codeOf);
    const emails = [INBOX, LEE, BUYER];

    assert.ok(codes.length >= 2, "two codes went");
    assert.ok(w.stores.jobs.writes.some((x) => x.key === pathOf(w.number)),
      "the job wrote its record");
    for (const write of w.stores.jobs.writes) {
      holdsNone(JSON.stringify(write.value ?? null), { emails, codes },
        `the jobs store's ${write.key}`);
    }
    holdsNone(to(w.box.sent, DEV).map(textOf).join("\n"), { emails, codes },
      "the farm's alerts");
  });

// --- D19 and D21c, from the #1044 criteria tests --------------------------

// Every console line from here to the test's end, parsed where it is
// JSON, as lib/log.mjs writes it. The console itself stays quiet.
const capture = (t) => {
  const lines = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      const raw = args.map(String).join(" ");

      try {
        lines.push(JSON.parse(raw));
      } catch {
        lines.push({ raw });
      }
    });
  }

  return lines;
};

// A `mail` option that keeps what it was given.
const mailbox = () => {
  const sent = [];

  return {
    sent,
    mail: async (message) => {
      sent.push(message);

      return { id: `m${sent.length}`, driver: "test" };
    },
  };
};

const sentTo = (sent, email) => sent.filter((m) => [].concat(m.to)
  .join(" ").toLowerCase().includes(email.toLowerCase()));

const CODES = /[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){3}/g;
const codesIn = (message) => [...new Set(textOf(message).match(CODES)
  || [])];
const after = (ms, from = NOW) => new Date(from.getTime() + ms);

// Whether `value` holds Pat's name or address anywhere.
const namesPat = (value) => {
  const text = JSON.stringify(value).toLowerCase();

  return text.includes(PAT.email) || text.includes(PAT.name.toLowerCase());
};

// Pat's account: a customer record and a session.
const account = async () => {
  const stores = testStores();

  await saveCustomer(stores, {
    email: PAT.email, firstName: "Pat", lastName: "Example", name: PAT.name,
  });
  await createSession(stores, PAT.email, { now: NOW });

  return stores;
};

const remove = (stores, { env: given = SECRET, mail, now: when = NOW } = {}) =>
  forgetCustomer(stores, PAT.email, {
    apply: true, env: given, news: NEWS, now: when, mail, by: "tester",
  });

const jobs = (stores, when, { env: given = SECRET, mail }) =>
  runJobs(stores, { env: given, mail, now: when, realNow: when });

// The log lines from `from` on whose event names a scrub or a clear.
const scrubLines = (lines, from) => lines.slice(from)
  .filter((l) => /scrub|clear/i.test(String(l.event || "")));

const allText = (lines) => lines.map((l) => JSON.stringify(l)).join("\n");

// The first swap of `key` whose new value `when` picks out throws,
// once, as a function killed at that moment would.
const crashOnSwap = (store, key, when) => {
  const real = store.swap.bind(store);
  const state = { crashed: false };

  store.swap = async (k, value, ...rest) => {
    if (!state.crashed && k === key && when(value)) {
      state.crashed = true;
      throw new Error("killed");
    }

    return real(k, value, ...rest);
  };

  return state;
};

describe("#1044, deleting an account and the gift cards it touches", () => {
  it("19. What a finished send leaves behind is scrubbed by the next jobs "
    + "run. A crash between a send and its scrub does not leave a deleted "
    + "person's name or address on the card.", async (t) => {
    const lines = capture(t);
    const stores = await account();
    const box = mailbox();
    // Bea's card on its way to Pat, who deletes their account meanwhile.
    const { card } = await issueCard(stores, {
      amount: 5_000, buyer: BEA, recipient: PAT, message: MESSAGE,
      deliverOn: SEND_DAY, origin: "site", now: NOW,
    });

    assert.equal((await remove(stores, { mail: box.mail })).ok, true);

    const crash = crashOnSwap(stores.orders, cardKey(card.number),
      (value) => !!value && !!value.scrubbedAt);

    await jobs(stores, ON_THE_DAY, { mail: box.mail }).catch(() => null);

    const letters = sentTo(box.sent, PAT.email);

    assert.equal(crash.crashed, true, "killed between the send and its scrub");
    assert.equal(letters.length, 1, "the card went out");

    const from = lines.length;

    await jobs(stores, after(HOUR, ON_THE_DAY), { mail: box.mail });
    assert.equal(namesPat(await getCard(stores, card.number)), false,
      "the next run leaves no name or address of Pat's on the card");
    assert.equal(sentTo(box.sent, PAT.email).length, 1, "and sends nothing");

    const scrubs = scrubLines(lines, from);

    assert.ok(scrubs.length > 0, "the scrub is logged");
    holdsNone(allText(scrubs), {
      emails: [PAT.email, BEA.email], codes: letters.flatMap(codesIn),
    }, "the scrub's log line");
  });

  // 21's third case alone; its other two stay with phase 6.
  it("21. Three things only an implementer's extra test or nothing covers "
    + "get a criteria test each, as sub-cases of one test named for them: "
    + "a card with no address to send to is never marked sent.",
  async (t) => {
    await t.test("no address: never marked sent", async (s) => {
      const lines = capture(s);
      const stores = testStores();
      const box = mailbox();
      const { card } = await issueCard(stores, {
        amount: 3_000, recipient: ROBIN, deliverOn: SEND_DAY, origin: "site",
        now: NOW,
      });

      // Its address gone, as a scrub before its day leaves it.
      await swapCard(stores, card.number, (stored) => ({
        ...stored, recipient: null, buyer: null,
      }));

      for (const when of [ON_THE_DAY, after(DAY, ON_THE_DAY)]) {
        assert.deepEqual(await deliverDue(stores, {
          env: SECRET, mail: box.mail, now: when,
        }), [], "nothing sent");
      }
      // No card email. The farm's alert of the card left unsent may
      // come (round 2, criterion 1).
      assert.deepEqual(numbersIn(box.sent), [], "no card emailed");

      const stored = await getCard(stores, card.number);

      assert.ok(!stored.delivery, "never marked sent");
      assert.ok(!(stored.emails && stored.emails.giftCard));
      assert.ok(await stores.orders.get(openKey(card.number)), "still owed");
      assert.ok(lines.some((l) => l.event === "giftcard.send_failed"
        && l.card === card.number), "logged for the farm");
    });
  });
});
