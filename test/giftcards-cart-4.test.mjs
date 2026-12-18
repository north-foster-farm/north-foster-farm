// Criteria tests for gift cards, step 4 (cards in the cart), the third
// fix round, after security's and QA's third looks at the pull request
// that sold cards in the cart: criteria 31 to 35. The page's side of
// criteria 32 and 35 is e2e/giftcards-cart-4.spec.mjs, under the same
// names.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Where a rule's words are a draft, the test holds
// what they say, not how.
//
// Readings where the criteria leave a detail open, each for the
// coordinator to rule on:
// - `giftcards list --held` takes the flag as `flags.held`, and prints
//   one line for each held card.
// - "How long held" is a number of minutes, hours or days.
// - A sent card's line in the account's orders carries the day it was
//   sent somewhere beside `giftCard.on`.

import assert from "node:assert/strict";
import { test } from "node:test";

import * as account from "../netlify/functions/lib/account.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { getCustomer, getOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  BUYER, FARM, SHOWN, TODAY, at, body, cardLines, emailed, env, now, outbox,
  paid, place, to,
} from "./giftcard-world.mjs";
import {
  KIT, alertsOf, cardMails, cli, later, numbersIn, quiet,
} from "./giftcard-sales.mjs";
import { ORDINARY } from "./giftcard-words.mjs";

const ROBIN = "robin@example.com";
const cliEnv = { ...env, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };
const HOUR_MS = 3_600_000;
const NUMBERS = /\b\d{4}-\d{3,}\b/g;
const NUMBER = /\b\d{4}-\d{3,}\b/;

const hoursOn = (hours) => new Date(now.getTime() + hours * HOUR_MS);

// The cards emailed `n` at a time to Robin, in one order. -> the order
// as the page posts it
const toRobin = (n, customer = {}) => body(Array.from({ length: n },
  () => emailed(10)), n * 1000, { fulfilment: null, customer });

// What the farm's CLI prints for `action`. -> its lines, one string
const said = async (stores, action, rest, {
  flags = {}, when = later, mail = outbox().mail,
} = {}) => {
  const { giftcardsCommand } = await cli();
  const lines = [];

  await giftcardsCommand(action, rest, {
    stores, flags, out: (s) => lines.push(String(s)), env: cliEnv, mail,
    now: when,
  });

  return lines.join("\n");
};

const heldList = (stores, when = later) => said(stores, "list", [], {
  flags: { held: true }, when,
});

const jobsAt = (w, when) => runJobs(w.stores, {
  now: when, env, mail: w.mail, square: recordedSquare,
});

// --- 31 ---------------------------------------------------------------

// Five cards to Robin, then seven more, one order each by a buyer of
// its own: the seven are held. -> { stores, sent, mail, orders, held }
const sevenHeld = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();
  const orders = [];

  await paid(stores, toRobin(5), { mail });
  for (let n = 1; n <= 7; n += 1) {
    orders.push(await paid(stores, toRobin(1, {
      email: `b${n}@example.com`,
    }), { mail }));
  }

  return {
    stores, sent, mail, orders,
    held: orders.map((o) => cardLines(o)[0].card),
  };
};

// The held cards stay marked, and the CLI shows them as held.
const assertMarked = async () => {
  const w = await sevenHeld();

  for (const hours of [5, 24, 30]) await jobsAt(w, hoursOn(hours));

  const listed = await heldList(w.stores, hoursOn(31));

  assert.deepEqual(listed.match(NUMBERS), w.held, "every held card listed");
  for (const line of listed.split("\n").filter((l) => NUMBER.test(l))) {
    assert.match(line, /\$10\b/, `the amount: ${line}`);
    assert.match(line, /2026-10-06|October 6|Oct 6/, `the send day: ${line}`);
    assert.match(line, /\b\d+\s*(?:minutes?|hours?|days?)\b/i,
      `how long held: ${line}`);
  }
  assert.ok(!SHOWN.test(listed), "no code");
  assert.ok(!listed.includes(ROBIN), "no address unmasked");

  const all = (await said(w.stores, "list", [])).split("\n");

  for (const number of w.held) {
    assert.match(all.find((l) => l.includes(number)) || "", /held/i,
      `list says ${number} is held`);
    assert.match(await said(w.stores, "show", [number]), /held/i,
      `show says ${number} is held`);
  }
};

// Seven held cards: alerted again once a day past a day held, each time
// with how many.
const assertRealerted = async () => {
  const w = await sevenHeld();
  const alerts = () => alertsOf(w.sent, "giftcard.held");

  assert.equal(alerts().length, 1, "the day's alert for Robin's inbox");
  await jobsAt(w, hoursOn(5));
  assert.equal(alerts().length, 1, "not again within the day");
  await jobsAt(w, hoursOn(25));
  assert.equal(alerts().length, 2, "again past 24 hours held");
  assert.match(String(alerts()[1].text), /\b7\b/, "saying how many");
  await jobsAt(w, hoursOn(26));
  assert.equal(alerts().length, 2, "once that day");
  await jobsAt(w, hoursOn(49));
  assert.equal(alerts().length, 3, "and once the next");
};

// The alert's steps, followed as written, send all seven, and each
// order ends as a sent card's order does.
const assertStepsFollowed = async () => {
  const w = await sevenHeld();
  const [alerted] = alertsOf(w.sent, "giftcard.held");
  const steps = String(alerted && alerted.text);

  assert.ok(steps.includes("bin/nff giftcards list --held"),
    "the steps run the list");
  assert.ok(steps.includes("bin/nff giftcards send"), "and send each card");
  for (const number of (await heldList(w.stores)).match(NUMBERS) || []) {
    await said(w.stores, "send", [number], { mail: w.mail });
  }
  assert.deepEqual(numbersIn(cardMails(to(w.sent, ROBIN))).slice(5).sort(),
    [...w.held].sort(), "all seven sent");
  assert.equal((await heldList(w.stores)).match(NUMBERS), null,
    "none held after");
  for (const order of w.orders) {
    assert.equal((await getOrder(w.stores, order.id)).status, "fulfilled",
      `${order.id} finished`);
  }
  assert.doesNotMatch(await said(w.stores, "show", [w.held[0]]), /held/i,
    "a sent card is not held");
  await assert.rejects(said(w.stores, "send", [w.held[0]]),
    "a card already sent is refused");
  await jobsAt(w, hoursOn(73));
  assert.equal(alertsOf(w.sent, "giftcard.held").length, 1,
    "no alert with none held");
};

// A held card counts toward no limit: a day after the first send, the
// four sent 12 hours later leave room for one more.
const assertHeldNotCounted = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();

  await paid(stores, toRobin(1), { mail });
  await paid(stores, toRobin(4), { mail, when: hoursOn(12) });
  await paid(stores, toRobin(1), { mail, when: hoursOn(12) });
  assert.equal(cardMails(to(sent, ROBIN)).length, 5, "the sixth held");
  await paid(stores, toRobin(1), { mail, when: hoursOn(24.1) });
  assert.equal(cardMails(to(sent, ROBIN)).length, 6,
    "a day on, one more goes");
};

test("31. Every held card can be found and sent.", async (t) => {
  quiet(t);

  await assertMarked();
  await assertRealerted();
  await assertStepsFollowed();
  await assertHeldNotCounted();
});

// --- 32 ---------------------------------------------------------------

const FARM_SENDS = /\b(?:we|we'll|we will|the farm)\b[^.\n]*\bsend/i;

test("32. Nobody is told a held card went today.", async (t) => {
  quiet(t);

  const stores = testStores();
  const { sent, mail } = outbox();
  const lee = "lee@example.com";

  await paid(stores, toRobin(5));

  const order = await paid(stores, body([
    emailed(10), emailed(10, { to: "Kit Example", email: KIT }),
  ], 2000, { fulfilment: null, customer: { email: lee } }), { mail });
  const [held, going] = cardLines(order).map((l) => l.card);
  const linesOf = (m) => String(m && m.text).split("\n");
  const confirmed = linesOf(to(sent, lee)
    .find((m) => /confirmed/i.test(m.subject)));
  const about = (lines, number) => lines.filter((l) => l.includes(number));

  assert.ok(about(confirmed, held).length > 0, "the held card is listed");
  assert.ok(about(confirmed, held).every((l) => !/today/i.test(l)),
    `not "today": ${about(confirmed, held).join(" / ")}`);
  assert.ok(confirmed.some((l) => FARM_SENDS.test(l)),
    "a line says the farm sends it");
  assert.ok(about(confirmed, going).some((l) => /by email today/i.test(l)),
    "the card not held reads as before");

  const notice = linesOf(to(sent, FARM)
    .find((m) => /^New order/.test(m.subject)));
  const markedHeld = (number) => notice.some((l, i) => l.includes(number)
    && /held/i.test(`${notice[i - 1] || ""} ${l}`));

  assert.ok(markedHeld(held), "the farm's notice says it is held");
  assert.ok(!markedHeld(going), "and not the other");
});

// --- 33 ---------------------------------------------------------------

// QA's fresh ordinary messages (.ignored/qa/probe-plain-3.mjs).
const ORDINARY_3 = [
  "Meet us at 12 Main St. Apt 4B, Foster RI", "Come by 99 Elm St.Foster",
  "Zip 02825-1234", "See you Sat. 10:30-11:00 a.m.", "Pickup 9:00am-12:00pm",
  "Here is $100.00, enjoy", "$1,250 worth of chicken", "Two dozen eggs @ $5",
  "Eggs 2@$5 a dozen", "Approx. 3 lbs. each", "Mon.-Fri. only",
  "See the photo.jpg I sent", "Open the recipe.pdf later",
  "Love you...see you.", "Happy 50th! 1975 - 2025",
  "Married 25 years, 2000-2025", "Joyeux anniversaire! 06.10.2026",
  "Feliz aniversario, 10/06/2026", "Parabéns pelo aniversário.Te amo muito",
  "Obrigado por tudo, querida. Beijos", "Feliz Natal.Com amor, Vovó",
  "¡Gracias por todo!Un abrazo", "gracias.me encanta tu granja",
  "Para ti y los niños.Us", "Bonne fête maman.Je t'aime",
  "Merci pour tout. Grosses bises, Léa", "À bientôt.Co-voiturage dimanche?",
  "Hope the polka dot co-op likes them", "Made in the U.S.A., like you",
  "From all of us at Smith & Co.", "Washington, D.C. misses you",
  "Room 101.Info desk says hi", "More.info at the stall",
  "Ch. 7 of the cookbook", "Vol.2 of our dinners", "No.1 Grandpa",
  "Thanks a ton.Me and the kids", "love, the Joneses.us too",
  "Chapter 3.Club soup night", "Go Pats! 34-17 final",
  "Call me maybe? (Not a number)", "Your order #10293847 is on me",
  "Happy 2026!", "Ten.Four, good buddy",
];
const PHONES_3 = [
  "Call 401\u2010555\u20100199", "Call 401\u2013555\u20130199",
  "Call \u0664\u0660\u0661\u0665\u0665\u0665\u0660\u0661\u0669\u0669",
  "Call 1-401-555-0199", "Call +44 20 7946 0958", "Call 555-0199",
  "Call 555.0199 now", "Call 401/555/0199", "Call 401, 555, 0199",
  "Call +1 (401) 555-0199",
];
const LINKS_3 = [
  "visit evil.com", "visit evil.net/x", "visit EVIL.ORG today",
  "at evil.io!", "visit evil.biz", "visit evil.ly", "visit evil.xyz",
  "visit evil.me/claim", "visit evil.us/claim", "visit evil.co/claim",
  "visit evil.info/claim", "visit evil.top/claim", "visit evil.link/claim",
  "visit evil.click/claim", "visit evil.shop/claim", "visit evil.app/claim",
  "visit evil dot com", "visit evil dot net", "visit evil dot org",
  "visit evil．com", "visit evil[.]com", "visit evil(.)com",
  "write pat@farmstand", "write pat@example.museum",
];
// The rule's edges, which pass.
const TAKEN_3 = [
  "1975 - 2025", "2000-2025", "06.10.2026", "Zip 02825-1234", "#10293847",
  "visit the farm.me today", "see you at the co.op", "a polka dot co",
  "Eggs 2@$5 a dozen", "Order 12345678 is on me",
];

const answerTo = async (card, customer = {}) => (await place(testStores(),
  body([emailed(25, card)], 2500, { fulfilment: null, customer })));

const assertTaken = async (card, what) => {
  const { status, data } = await answerTo(card);

  assert.equal(status, 200, `${what}: ${JSON.stringify(data.errors)}`);
};

const assertRefused = async (card, what) => {
  const { status, data } = await answerTo(card);

  assert.equal(status, 422, what);
  assert.ok(data.errors && data.errors.giftCard, `${what}: errors.giftCard`);
};

test("33. The phone and link rules, narrowed again.", async (t) => {
  quiet(t);

  for (const message of [...ORDINARY_3, ...ORDINARY, ...TAKEN_3]) {
    await assertTaken({ message }, `message "${message}"`);
  }
  for (const words of [...PHONES_3, ...LINKS_3]) {
    await assertRefused({ message: words }, `message "${words}"`);
    await assertRefused({ to: `Robin ${words}` }, `to "${words}"`);
  }
});

// --- 34 ---------------------------------------------------------------

const AS_THE_FARM = [
  "Foster Farm", "N. Foster Farm", "Nórth Föster Fârm",
  "ɴᴏʀᴛʜ ꜰᴏꜱᴛᴇʀ ꜰᴀʀᴍ", "Fosterfarm Friends", "North Foster Farm",
];
const NOT_THE_FARM = [
  "Søren Foster", "Łukasz Farmer", "José", "The North Fosters",
  "The Fosters",
];
const ALPHABET = /alphabet/i;

const refusal = async (card, customer) => {
  const { status, data } = await answerTo(card, customer);

  return status === 422 && data.errors ? data.errors.giftCard : null;
};

test("34. A name cannot pose as the farm, however it is lettered.",
  async (t) => {
    quiet(t);

    for (const name of AS_THE_FARM) {
      const asRecipient = await refusal({ to: name });
      const asGiver = await refusal({}, { firstName: name, lastName: "Care" });

      assert.ok(asRecipient, `to "${name}" refused`);
      assert.ok(asGiver, `giver "${name}" refused`);
      assert.doesNotMatch(`${asRecipient} ${asGiver}`, ALPHABET,
        `"${name}" is the farm's name, not mixed alphabets`);
    }
    for (const name of NOT_THE_FARM) {
      assert.equal(await refusal({ to: name }), null, `to "${name}"`);
      assert.equal(await refusal({}, { firstName: name }), null,
        `giver "${name}"`);
    }
    assert.notEqual(await refusal({ to: "North Foster Farm" }),
      await refusal({ to: "P\u0430t Example" }),
      "the farm's name and mixed alphabets are told apart");
  });

// --- 35 ---------------------------------------------------------------

test("35. The account's view of a card order says what was bought.",
  async (t) => {
    quiet(t);

    const stores = testStores();
    const w = { stores, mail: outbox().mail };
    const waiting = await paid(stores, toRobin(1));
    const sentLater = await paid(stores, body([emailed(10, {
      on: "2026-10-09",
    })], 1000, { fulfilment: null }));

    await jobsAt(w, at("2026-10-09", 9));

    const customer = await getCustomer(stores, BUYER);
    const { orders } = await account.listOrders(stores, customer, {
      now: at("2026-10-09", 10),
    });
    const lineOf = (order) => orders.find((o) => o.id === order.id)
      .lines.find((l) => l.giftCard);
    const beside = (line) => JSON.stringify({
      ...line, giftCard: { ...line.giftCard, on: null },
    });

    for (const line of [lineOf(waiting), lineOf(sentLater)]) {
      assert.equal(line.giftCard.to, "Robin Example", "whom it is to");
      assert.ok(!SHOWN.test(JSON.stringify(line)), "no code");
      assert.ok(!/codeHash/.test(JSON.stringify(line)), "nor its hash");
    }
    assert.equal(lineOf(waiting).giftCard.on, TODAY, "its send day");
    assert.ok(beside(lineOf(sentLater)).includes("2026-10-09"),
      "a sent card says when it was sent");
  });
