// Criteria tests for #1066 (gift cards in the cart: follow-ups from
// the last reviews): criteria 36, 37 (as revised), 40 and 41. The
// account page's side of criterion 36 is e2e/giftcards-cart-5.spec.mjs,
// under the same name. Criteria 38 and 39 were dropped: the earlier
// tests' refusals stand.
//
// Written before the fix, by a different agent. What each test expects
// is the contract.
//
// Readings where the criteria leave a detail open, each for the
// coordinator to rule on:
// - The account's order data marks a held card as the paid answer
//   does, `held: true` on its line (or on the line's `giftCard`).
// - A sent card's line carries `giftCard.sentAt`, as criterion 35's
//   fix made it.

import assert from "node:assert/strict";
import { test } from "node:test";

import * as account from "../netlify/functions/lib/account.mjs";
import { getCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  SHOWN, body, cardLines, emailed, env, outbox, paid, place, to,
} from "./giftcard-world.mjs";
import {
  KIT, cardMails, cli, later, numbersIn, quiet,
} from "./giftcard-sales.mjs";

const ROBIN = "robin@example.com";
const LEE = "lee@example.com";
const cliEnv = { ...env, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };

// Cards emailed, one line for each of `emails`, bought by `buyer`.
// -> the order as the page posts it
const cardsTo = (emails, buyer) => body(emails.map((email) =>
  emailed(10, { email })), emails.length * 1000, {
  fulfilment: null, customer: buyer ? { email: buyer } : {},
});

// Robin's inbox at its day's five, then Lee's order of a card to Robin,
// which is held, and one to Kit, which goes. -> { stores, sent, payload,
// answer, held, going }
const heldWorld = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();

  await paid(stores, cardsTo([ROBIN, ROBIN, ROBIN, ROBIN, ROBIN]),
    { mail });

  const payload = cardsTo([ROBIN, KIT], LEE);
  const answer = await place(stores, payload, { mail });
  const lines = (answer.data.lines || []).filter((l) => l.giftCard);
  const [held, going] = lines.map((l) => l.card);

  return { stores, sent, mail, payload, answer, held, going };
};

const isHeld = (line) => !!line
  && (line.held === true || !!(line.giftCard && line.giftCard.held));

// --- 36 ---------------------------------------------------------------

// The account's line for card `number` of Lee's orders.
const accountLine = async (stores, number) => {
  const customer = await getCustomer(stores, LEE);
  const { orders } = await account.listOrders(stores, customer,
    { now: later });

  return orders.flatMap((o) => o.lines).find((l) => l.card === number);
};

test("36. The account page tells the truth about a held card.",
  async (t) => {
    quiet(t);

    const w = await heldWorld();
    const before = await accountLine(w.stores, w.held);

    assert.ok(isHeld(before), `the data says held: ${JSON.stringify(before)}`);
    assert.ok(!SHOWN.test(JSON.stringify(before)), "no code");
    assert.ok(!isHeld(await accountLine(w.stores, w.going)),
      "a card that went is not held");

    const { giftcardsCommand } = await cli();

    await giftcardsCommand("send", [w.held], {
      stores: w.stores, flags: {}, out: () => {}, env: cliEnv,
      mail: w.mail, now: later,
    });

    const after = await accountLine(w.stores, w.held);

    assert.ok(!isHeld(after), "sent, it is held no more");
    assert.equal(after.giftCard.sentAt, later.toISOString(),
      "it says when it was sent");
    assert.ok(!SHOWN.test(JSON.stringify(after)), "and still no code");
  });

// --- 40 ---------------------------------------------------------------

test("40. A paid order with a held card always says so.", async (t) => {
  quiet(t);

  const w = await heldWorld();
  const lineOf = (answer, number) => answer.data.lines
    .find((l) => l.card === number);

  assert.equal(w.answer.status, 200, JSON.stringify(w.answer.data));
  assert.ok(isHeld(lineOf(w.answer, w.held)), "the held card says held");
  assert.ok(!isHeld(lineOf(w.answer, w.going)), "the other does not");

  // The same submission sent again answers the same.
  const again = await place(w.stores, w.payload, { mail: w.mail });

  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.ok(isHeld(lineOf(again, w.held)), "a repeat answer says held");

  const none = await place(testStores(), cardsTo([KIT], LEE));

  assert.equal(none.status, 200, JSON.stringify(none.data));
  assert.ok(!none.data.lines.some(isHeld), "an order with none held");
});

// --- 41 ---------------------------------------------------------------

test("41. A trailing dot does not make a new inbox.", async (t) => {
  quiet(t);

  const stores = testStores();
  const { sent, mail } = outbox();

  await paid(stores, cardsTo([ROBIN, ROBIN, ROBIN, ROBIN, ROBIN]),
    { mail });

  const order = await paid(stores, cardsTo([`${ROBIN}.`], LEE), { mail });
  const [line] = cardLines(order);
  const mails = cardMails(sent);

  assert.equal(mails.length, 5, `five go: ${mails.map((m) => m.to)}`);
  assert.ok(!numbersIn(mails).includes(line.card), "the sixth is held");
  assert.equal(to(sent, `${ROBIN}.`).filter((m) => cardMails([m]).length)
    .length, 0, "nothing to the dotted spelling");
});

// --- 37 ---------------------------------------------------------------

// Separate numbers, which pass.
const NUMBERS_APART = [
  "From 1985-2025, 40 years", "1985 - 2025, 40 years together",
  "Dates: 10/6/2026, 10/7", "Ages 1, 2, 3, 4, 5, 6, 7, 8, 9, 10",
  "Countdown 10 9 8 7 6 5 4 3 2 1",
];
// Phone numbers, which stay refused: ten digits in one run (ruled), and
// every spelling refused at step 4.
const PHONES = [
  "Order #1029384756 is on me",
  "Call 401-555-0199 to claim", "Text (401) 555 0199", "Call 4015550199",
  "Call 555-0199", "Call 401.555.0199", "Call 401 555 0199",
  "Call 401\u2060555\u20600199", "Call 4\u200D0\u200C1\u00AD5550199",
  "Call 401\u2010555\u20100199", "Call 401\u2013555\u20130199",
  "Call 401\u2014555\u20140199",
  "Call \u0664\u0660\u0661\u0665\u0665\u0665\u0660\u0661\u0669\u0669",
  "Call 1-401-555-0199", "Call +44 20 7946 0958", "Call 555.0199 now",
  "Call 401/555/0199", "Call 401, 555, 0199", "Call +1 (401) 555-0199",
];

// The answer to one card with `card`'s words. -> { status, errors }
const answerTo = async (card) => {
  const { status, data } = await place(testStores(), body([emailed(25,
    card)], 2500, { fulfilment: null }));

  return { status, errors: data.errors || {} };
};

test("37. A list of separate numbers is not a phone number.", async (t) => {
  quiet(t);

  for (const words of NUMBERS_APART) {
    for (const card of [{ message: words }, { to: `Robin ${words}` }]) {
      const { status, errors } = await answerTo(card);

      assert.equal(status, 200, `${JSON.stringify(card)}: ${
        JSON.stringify(errors)}`);
    }
  }
  for (const words of PHONES) {
    for (const card of [{ message: words }, { to: `Robin ${words}` }]) {
      const { status, errors } = await answerTo(card);

      assert.equal(status, 422, `${JSON.stringify(card)} is taken`);
      assert.ok(errors.giftCard, `${JSON.stringify(card)}: errors.giftCard`);
    }
  }
});
