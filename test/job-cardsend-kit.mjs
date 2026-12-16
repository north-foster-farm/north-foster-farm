// The world of the round 2 criteria tests for the gift card send on the
// job base (test/job-cardsend-2.test.mjs): Lee's order of one card to
// Robin's inbox, the jobs run, the farm's commands, a refund's void and
// an account deleted. As test/job-cardsend.test.mjs has it.

import { giftcardsCommand } from "../bin/giftcards.mjs";
import { jobsCommand } from "../bin/jobs.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { sentKey } from "../netlify/functions/lib/giftcard-limit.mjs";
import { voidCard } from "../netlify/functions/lib/giftcards.mjs";
import { JOBS, runJobs } from "../netlify/functions/lib/jobs.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  DEV, at, body, cardLines, emailed, env, now, outbox, paid, to,
} from "./giftcard-world.mjs";
import { numbersIn } from "./giftcard-sales.mjs";
import { watched } from "./job-kit.mjs";

export const INBOX = "robin@example.com";
export const LEE = "lee@example.com";
export const MESSAGE = "Happy holidays, love from the coop";
// A card's day, two days on, and the jobs' first run on it.
export const DAY_OF = "2026-10-08";
export const AT_EIGHT = at(DAY_OF, 8, 5);
export const cliEnv = { ...env, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };
// Neither GIFT_CARD_CODE_SECRET nor MAINTENANCE_SECRET.
export const NO_SECRET = Object.fromEntries(Object.entries(cliEnv)
  .filter(([name]) => !/SECRET$/.test(name)));
export const ROTATED = { ...cliEnv, GIFT_CARD_CODE_SECRET: "another-secret" };
export const NEWS = { removeContact: async () => "removed" };

const pathOf = (number) => `job/giftcard-send/${number}`;

export const recordOf = (stores, number) =>
  stores.jobs.data.get(pathOf(number)) || null;

// Whether a mail carries a gift card.
export const isCard = (m) => /gift card/i.test(String(m.subject));

// `n` cards emailed to the inbox, each on `on` (none: today), with
// `message`, bought by `buyer`.
const cardsTo = (n, { on = null, buyer = null, message = "" } = {}) => body(
  Array.from({ length: n }, () => emailed(10, {
    ...(on ? { on } : {}), ...(message ? { message } : {}),
  })), n * 1000, {
    fulfilment: null, customer: buyer ? { email: buyer } : {},
  });

// Lee's order of one card to the inbox, on `on` (null: today), paid at
// `when`, after `before` cards to it went today at 9 AM. The jobs
// store is watched from the start. -> { stores, box, order, number }
export const shop = async ({
  before = 0, on = DAY_OF, when = now, message = "", stores = testStores(),
} = {}) => {
  const box = outbox();

  stores.jobs = watched(stores.jobs);
  if (before) await paid(stores, cardsTo(before), { mail: box.mail });

  const order = await paid(stores, cardsTo(1, { on, buyer: LEE, message }),
    { mail: box.mail, when });

  return { stores, box, order, number: cardLines(order)[0].card };
};

// The emails that carry card `number`, whatever their subject.
export const mailsOf = (w, number = w.number) => to(w.box.sent, INBOX)
  .filter((m) => numbersIn([m]).includes(number));

// How many times the inbox's count holds the card.
export const countsOf = async (w) => ((await w.stores.orders
  .get(sentKey(INBOX)))?.sends || []).filter((s) => s.card === w.number)
  .length;

export const jobsAt = (w, when, over = {}) => runJobs(w.stores, {
  now: when, realNow: when, env: cliEnv, mail: w.box.mail,
  square: recordedSquare, ...over,
});

// What the farm's command printed, or the error it ended with, as one
// text. -> { text, failed }
const said = async (run) => {
  const lines = [];

  try {
    await run((s) => lines.push(String(s)));

    return { text: lines.join("\n"), failed: false };
  } catch (error) {
    return { text: [...lines, String(error.message)].join("\n"),
      failed: true };
  }
};

// The farm's `bin/nff giftcards`. -> { text, failed }
export const farm = (w, action, rest, {
  flags = {}, when = at(DAY_OF, 10), envOf = cliEnv,
} = {}) => said((out) => giftcardsCommand(action, rest, {
  stores: w.stores, flags, out, env: envOf, mail: w.box.mail, now: when,
  by: "farmhand", confirm: async () => true,
}));

// The farm's `bin/nff jobs`. -> { text, failed }
export const jobsCli = (w, action, rest, {
  when = at(DAY_OF, 10), envOf = cliEnv,
} = {}) => said((out) => jobsCommand(action, rest, {
  stores: w.stores, out, clock: () => when, now: () => when,
  by: "farmhand", env: envOf, mail: w.box.mail, jobs: JOBS,
  confirm: async () => true,
}));

// The farm's alerts (Site alert: <kind>) from mail `from` on.
export const alertsFrom = (w, from = 0) => to(w.box.sent.slice(from), DEV)
  .filter((m) => /^Site alert: /.test(String(m.subject)));

export const kindOf = (m) => String(m.subject).slice("Site alert: ".length);

export const textOf = (m) =>
  `${m.subject || ""}\n${m.text || ""}\n${m.html || ""}`;

// A mail that takes the card's email and then fails, as a timeout does.
export const takesCards = (box) => async (m) => {
  box.sent.push(m);
  if (isCard(m)) throw new Error("timed out");

  return { id: `m${box.sent.length}`, driver: "test" };
};

// A mail that fails every card email, sending nothing, while `failing()`.
export const failsCards = (box, failing = () => true) => async (m) => {
  if (isCard(m) && failing()) throw new Error("Resend answered 500.");

  return box.mail(m);
};

// The card voided by a refund, as the farm's refund does.
export const refund = (w, when) => voidCard(w.stores, w.number, {
  reason: "Order refunded", refunded: true, now: when, by: "farm",
});

// An account for `person`: a customer record and a session.
export const account = async (stores, person, when = now) => {
  const [firstName, lastName] = person.name.split(" ");

  await saveCustomer(stores, { email: person.email, firstName, lastName,
    name: person.name });
  await createSession(stores, person.email, { now: when });
};

// The account deleted, as the customer's own deletion does.
export const forget = (stores, email, { when = now, mail } = {}) =>
  forgetCustomer(stores, email, { apply: true, env: cliEnv, news: NEWS,
    now: when, mail, by: "tester" });
