// Criteria tests for what was left on #1066 (Gift cards in the cart:
// follow-ups from the last reviews) after pull request #1067:
// criteria 1 to 6 of the coordinator's list, one test each, named for
// it. Criteria 7 to 9, the farm's `--to`, a deleted buyer's line and
// the refusal sentences, are test/job-cardsend-4.test.mjs.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Readings where a criterion leaves a detail open,
// each for the coordinator to rule on:
// - Criterion 2: a typed digit run of two or more groups never stands
//   as typed in the email's text or in any one text node of its HTML,
//   and no typed number of ten digits joins up across what was typed
//   apart. What a person reads is the text with its invisible format
//   characters taken out, and the HTML's text with its tags. The buyer's
//   receipt copy is the buyer's confirmation, which names the card's
//   recipient.
// - Criterion 4: the account's data, read for a held card that is no
//   longer owed (voided), does not mark it held.
// - Criterion 6: the seam is an export named `cardState(line,
//   timeZone)` from a module under assets/scripts/account/lib or
//   assets/scripts/order/lib, as the account page's other helpers are.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";

import * as account from "../netlify/functions/lib/account.mjs";
import { voidCard } from "../netlify/functions/lib/giftcards.mjs";
import { getCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  BUYER, SHOWN, body, emailed, outbox, paid, place, to,
} from "./giftcard-world.mjs";
import { KIT, cardMails, later, quiet } from "./giftcard-sales.mjs";

const ROBIN = "robin@example.com";
const LEE = "lee@example.com";
const TZ = "America/New_York";

// The answer to one card with `card`'s words. -> { status, errors }
const answerTo = async (card, customer = {}) => {
  const { status, data } = await place(testStores(), body([emailed(25,
    card)], 2500, { fulfilment: null, customer }));

  return { status, errors: data.errors || {} };
};

// Each of `words` in a message and in a recipient's name.
const asTyped = (words) => [{ message: words }, { to: `Robin ${words}` }];

const assertTaken = async (card) => {
  const { status, errors } = await answerTo(card);

  assert.equal(status, 200, `${JSON.stringify(card)}: ${
    JSON.stringify(errors)}`);
};

const assertRefused = async (card) => {
  const { status, errors } = await answerTo(card);

  assert.equal(status, 422, `${JSON.stringify(card)} is taken`);
  assert.ok(errors.giftCard, `${JSON.stringify(card)}: errors.giftCard`);
};

// --- 1 ----------------------------------------------------------------

test("1. A comma between a group of three digits and a group of four " +
  "does not make a phone number: \"Room 101, 2025\", \"Apt 305, 1234 " +
  "Main St\" and \"Lot 300, 2024 harvest\" are allowed in a name or " +
  "message. Three digits, a space, four digits stays refused (\"Highway " +
  "101 1999 road trip\"): that is a local number's shape.", async (t) => {
  quiet(t);

  for (const words of ["Room 101, 2025", "Apt 305, 1234 Main St",
    "Lot 300, 2024 harvest"]) {
    for (const card of asTyped(words)) await assertTaken(card);
  }
  for (const card of asTyped("Highway 101 1999 road trip")) {
    await assertRefused(card);
  }
});

// --- 2 ----------------------------------------------------------------

// A run of digits and the marks that join a phone number's parts, as a
// mail app might read them together.
const RUN = /\d(?:[\s\-.()/,]*\d)*/g;
const FORMAT = /\p{Cf}/gu;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", "#39": "'",
  "#x27": "'", nbsp: " ", "#160": " " };
const decoded = (s) => s.replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? m);

// The places a mail app reads as one: the text, and each text node of
// the HTML. -> [string]
const places = (m) => [String(m.text || ""),
  ...String(m.html || "").split(/<[^>]*>/).map(decoded)];

// What a person reads: the text, and the HTML's text, with no format
// character.
const visible = (m) => {
  let html = String(m.html || "");
  let was;

  do {
    was = html;
    html = html.replace(/<[^>]*>/g, "");
  } while (html !== was);

  return [String(m.text || "").replace(FORMAT, ""),
    decoded(html).replace(FORMAT, "")];
};

// The typed digit run of `words`, first digit to last, as typed.
const runOf = (words) => (String(words).match(RUN) || [])
  .sort((a, b) => b.length - a.length)[0] || "";

// Whether a mail lets typed `words` stand as a number: the run as
// typed, of two or more groups, in one place.
const standsIn = (m, words) => {
  const run = runOf(words);

  return /\d\D+\d/.test(run) && places(m).some((s) => s.includes(run));
};

// Whether any one place joins `digits` into one run.
const joinsIn = (m, digits) => places(m).some((s) => (s.match(RUN) || [])
  .some((r) => r.replace(/\D/g, "").includes(digits)));

// Lee's card to Robin with these typed words, sent at payment. -> {
// card: the card's email, copy: the buyer's mails }
const sentWith = async ({ to: name = "Robin Example", message, giver }) => {
  const { sent, mail } = outbox();

  await paid(testStores(), body([emailed(25, {
    to: name, ...(message ? { message } : {}),
  })], 2500, { fulfilment: null, customer: giver || {} }), { mail });

  const [card] = cardMails(to(sent, ROBIN));

  assert.ok(card, "set up: the card's email went");

  return { card, copy: to(sent, BUYER).filter((m) => m !== card) };
};

// Ten digits in unusual groups, each in a field the email shows.
const UNUSUAL = [
  ["a message", { message: "Call 4015 550199 any time" }, "4015 550199"],
  ["the giver's name", { giver: { firstName: "Pat",
    lastName: "Example 40 15 55 01 99" } }, "40 15 55 01 99"],
  ["a message", { message: "Ring 401 555 01 99 later" }, "401 555 01 99"],
];

test("2. In the card email, no text a buyer typed (a name or a message) " +
  "can become a tappable phone number in a mail app: digit runs in it " +
  "are broken the same way the email already breaks typed text that " +
  "could become a link, for ten digits in unusual groups and for a " +
  "number split across the name and the message. What a person reads " +
  "is unchanged, and the buyer's receipt copy is treated the same.",
async (t) => {
  quiet(t);

  for (const [where, typed, words] of UNUSUAL) {
    await t.test(`${words}, in ${where}`, async () => {
      const { card } = await sentWith(typed);

      assert.ok(visible(card).every((s) => s.includes(words)),
        `a person still reads "${words}"`);
      assert.ok(!standsIn(card, words), `"${words}" stands as typed`);
      assert.ok(!joinsIn(card, words.replace(/\D/g, "")),
        `"${words}" joins up as one number`);
    });
  }

  await t.test("split across the giver's name and the message",
    async () => {
      const { card } = await sentWith({
        giver: { firstName: "Pat", lastName: "Example 401 555" },
        message: "0199 is the rest of it",
      });

      assert.ok(visible(card).every((s) => s.includes("401 555")
        && s.includes("0199 is the rest")), "a person still reads both");
      assert.ok(!standsIn(card, "401 555"), "\"401 555\" stands as typed");
      assert.ok(!joinsIn(card, "4015550199"), "the parts join up");
    });

  await t.test("the buyer's receipt copy", async () => {
    const words = "401 555 01 99";
    const { copy } = await sentWith({ to: `Robin ${words}` });
    const naming = copy.filter((m) => visible(m)
      .some((s) => s.includes(words)));

    assert.ok(naming.length > 0, "set up: the buyer's copy names Robin");
    for (const m of naming) {
      assert.ok(visible(m).every((s) => s.includes(words)),
        `${m.subject}: a person still reads "${words}"`);
      assert.ok(!standsIn(m, words), `${m.subject}: "${words}" stands`);
    }
  });
});

// --- 3 and 4 ----------------------------------------------------------

// Cards emailed, one line for each of `emails`, each on `on`, bought by
// `buyer`. -> the order as the page posts it
const cardsTo = (emails, buyer, on = null) => body(emails.map((email) =>
  emailed(10, { email, ...(on ? { on } : {}) })), emails.length * 1000, {
  fulfilment: null, customer: buyer ? { email: buyer } : {},
});

const isHeld = (line) => !!line
  && (line.held === true || !!(line.giftCard && line.giftCard.held));

// The account's line for card `number` of `email`'s orders.
const accountLine = async (stores, email, number) => {
  const customer = await getCustomer(stores, email);
  const { orders } = await account.listOrders(stores, customer,
    { now: later });

  return orders.flatMap((o) => o.lines).find((l) => l.card === number);
};

test("3. A card scheduled for a later day is not marked held, in the " +
  "paid answer and in the account's data.", async (t) => {
  quiet(t);

  const stores = testStores();
  const { status, data } = await place(stores,
    cardsTo([ROBIN], LEE, "2026-10-09"));

  assert.equal(status, 200, JSON.stringify(data));

  const line = data.lines.find((l) => l.giftCard);

  assert.ok(!isHeld(line), `the paid answer: ${JSON.stringify(line)}`);
  assert.ok(!isHeld(await accountLine(stores, LEE, line.card)),
    "the account's data");
});

test("4. The account's data says whether each card is still owed " +
  "(`deliveryOwed`).", async (t) => {
  quiet(t);

  const stores = testStores();
  const { mail } = outbox();

  await paid(stores, cardsTo([ROBIN, ROBIN, ROBIN, ROBIN, ROBIN]),
    { mail });

  const { data } = await place(stores, cardsTo([ROBIN, KIT], LEE),
    { mail });
  const [held, going] = data.lines.filter((l) => l.giftCard)
    .map((l) => l.card);

  assert.ok(isHeld(await accountLine(stores, LEE, held)),
    "set up: owed and held, it reads held");
  assert.ok(!isHeld(await accountLine(stores, LEE, going)),
    "sent, it is owed nothing");
  await voidCard(stores, held, { reason: "Order refunded", refunded: true,
    now: later, by: "farm" });

  const voided = await accountLine(stores, LEE, held);

  assert.ok(!isHeld(voided), `void, it is owed nothing: ${
    JSON.stringify(voided)}`);
  assert.ok(!SHOWN.test(JSON.stringify(voided)), "and no code");
});

// --- 5 ----------------------------------------------------------------

// Each shape the phone rule names, spelled with each separator.
const SHAPES = {
  "three, three and four digits": ["401 555 0199", "401-555-0199",
    "401.555.0199", "401/555/0199", "(401) 555-0199", "401, 555, 0199",
    "401 - 555 - 0199", "401. 555-0199"],
  "eleven digits beginning with 1": ["14015550199", "1 401 555 0199",
    "1-401-555-0199", "1.401.555.0199", "1 (401) 555-0199",
    "1 4015550199", "1, 401, 555, 0199"],
  "ten digits in a run": ["4015550199", "#1029384756"],
};

test("5. The phone rule refuses each of its shapes by name: three, " +
  "three and four digits, and eleven digits beginning with 1, whatever " +
  "separates the groups.", async (t) => {
  quiet(t);

  for (const [shape, spellings] of Object.entries(SHAPES)) {
    await t.test(shape, async () => {
      for (const words of spellings) {
        for (const card of asTyped(`Call ${words} soon`)) {
          await assertRefused(card);
        }
      }
    });
  }
});

// --- 6 ----------------------------------------------------------------

const LIBS = ["../assets/scripts/account/lib/",
  "../assets/scripts/order/lib/"];

// The page's `cardState`, from whichever module exports it, or null.
const findCardState = async () => {
  for (const dir of LIBS) {
    const url = new URL(dir, import.meta.url);

    for (const file of readdirSync(url).filter((f) => f.endsWith(".mjs"))) {
      const module = await import(new URL(file, url));

      if (typeof module.cardState === "function") return module.cardState;
    }
  }

  return null;
};

const lineOf = (over, giftCard = {}) => ({
  card: "2026-006", label: "Gift card No. 2026-006",
  giftCard: { amount: 5000, by: "email", to: "Robin Example",
    email: ROBIN, on: "2026-10-06", ...giftCard },
  ...over,
});

test("6. The account page's three lines for a held card are right " +
  "outside the browser tests too.", async () => {
  const cardState = await findCardState();

  assert.ok(cardState, "no module under assets/scripts/account/lib or " +
    "assets/scripts/order/lib exports cardState");

  const held = cardState(lineOf({ held: true }), TZ);

  assert.ok(held.includes("Robin Example"), `held: ${held}`);
  assert.match(held, /by email/i, `held: ${held}`);
  assert.match(held, /check/i, `held: ${held}`);
  assert.doesNotMatch(held, /October 6|today/i, `held: ${held}`);
  assert.doesNotMatch(held, SHOWN, `held: ${held}`);

  const sent = cardState(lineOf({ held: true },
    { sentAt: "2026-10-07T14:00:00.000Z" }), TZ);

  assert.match(sent, /sent/i, `sent: ${sent}`);
  assert.ok(sent.includes("October 7"), `sent: ${sent}`);
  assert.doesNotMatch(sent, /check/i, `sent: ${sent}`);

  const waiting = cardState(lineOf({}, { on: "2026-10-09" }), TZ);

  assert.ok(waiting.includes("October 9"), `not held: ${waiting}`);
  assert.doesNotMatch(waiting, /check|sent/i, `not held: ${waiting}`);
});
