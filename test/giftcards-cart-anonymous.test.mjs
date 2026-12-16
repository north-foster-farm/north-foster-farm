// Criteria test for gift cards, step 4 (cards in the cart), criterion
// 15: a card sent anonymously (James, 2026-12-15: "buyers can choose to
// send a gift card anonymously from the start, with no buyer message or
// details required"). The dialog's side is
// e2e/giftcards-cart-anonymous.spec.mjs, under the same name.
//
// Written before the implementation, by a different agent. What it
// expects is the contract. The words in place of a missing message are
// a draft, so the test holds what they say, not how: that a North
// Foster Farm gift card was received, the redeem page and the code.
//
// The buyer has a name and an address no other line of the test uses,
// so a record, an email, a PDF or a log line that holds any part of
// them is found by a plain search.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { scrub } from "../netlify/functions/lib/log.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { MORNING, SCHEDULE } from "./schedule-fixture.mjs";

const lib = () => import("../netlify/functions/lib/giftcards.mjs");

const TZ = "America/New_York";
const at = (day, h = 9, m = 0) => instant(day, h, m, TZ);
// Tuesday 6 October 2026, 9:00 AM, a send day three days out, and an
// on-farm pickup for the printed card.
const TODAY = "2026-10-06";
const LATER = "2026-10-09";
const now = at(TODAY);
const PICKUP = {
  method: "onfarm", date: "2026-10-07", onfarm: { window: MORNING },
};
const FARM = "farm@example.com";
const env = {
  FARM_NOTIFICATIONS_EMAIL: FARM,
  DEV_NOTIFICATIONS_EMAIL: "dev@example.com",
  URL: "https://x",
  PICKUP_SCHEDULE: SCHEDULE,
  GIFT_CARD_CODE_SECRET: "test-only-secret",
};

const BUYER = {
  firstName: "Quinn", lastName: "Testbuyer",
  email: "quinn.buyer@example.com", phone: "401-555-0199",
};
// Every form of the buyer a record or a line could hold: the name, the
// address as typed, masked and as the logs tag it, and the phone.
const BUYER_FORMS = [
  BUYER.firstName, BUYER.lastName, BUYER.email, "quinn.buyer",
  maskEmail(BUYER.email), scrub(BUYER.email), "555-0199", "5550199",
];

const ANONYMOUS_SUBJECT =
  "An anonymous gifter sent you a gift card to North Foster Farm";
const NAMED_SUBJECT =
  "Quinn Testbuyer sent you a gift card to North Foster Farm";
const GIFTER = /\ban anonymous gifter\b/i;
// What stands in for a missing message: a North Foster Farm gift card
// was received.
const RECEIVED = /\breceived\b[^.!?]*\bNorth Foster Farm gift card\b/i;
// A message's place left empty: a pair of quote marks or emphasis with
// nothing in it, or a label with nothing after it.
const EMPTY_MESSAGE = new RegExp("\"\\s*\"|“\\s*”|‘\\s*’|''|" +
  "_\\*\\*\\s*\\*\\*_|\\*\\*\\s*\\*\\*|message:\\s*(?:$|[\"“_*])", "im");
const MESSAGE = "Enjoy the eggs this winter";
const SHOWN = /\b[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}\b/;

// --- The order and its mail -------------------------------------------

const order = (lines, claimedTotal, fulfilment = null) => ({
  idempotencyKey: randomUUID(),
  attempt: 1,
  customer: { ...BUYER, contact: "call" },
  lines,
  ...(fulfilment ? { fulfilment } : {}),
  claimedTotal,
  payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
});

const outbox = () => {
  const sent = [];

  return {
    sent, mail: async (m) => sent.push(m) && { id: `m${sent.length}` },
  };
};

// Placed and paid, or the test stops here. -> the stored order
const pay = async (stores, payload, mail) => {
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }), {
    stores, square: recordedSquare, now, env, mail, sleep: async () => {},
  });
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));

  return getOrder(stores, data.orderId);
};

const to = (sent, email) => sent.filter((m) => [m.to].flat()
  .some((a) => String(a).toLowerCase().includes(email)));

const flat = (s) => String(s || "").replace(/\s+/g, " ");

// The words a PDF attachment shows. lib/pdf.mjs writes each piece of
// text as a literal string and deflates only its fonts, which are
// left out.
const WINDOWS = new TextDecoder("windows-1252");
const pdfWords = (attachment) => {
  const raw = Buffer.from(attachment.content, "base64").toString("latin1")
    .replace(/FlateDecode[^>]*>>\s*stream[\s\S]*?endstream/g, " ");
  const pieces = [...raw.matchAll(/\(((?:\\[\s\S]|[^\\)])*)\)\s*Tj/g)]
    .map(([, s]) => s.replace(/\\([0-7]{1,3}|[\s\S])/g, (all, c) =>
      (/^[0-7]/.test(c)
        ? WINDOWS.decode(Uint8Array.of(parseInt(c, 8))) : c)));

  return flat(pieces.join(" "));
};

const named = (m, filename) => (m.attachments || [])
  .find((a) => a.filename === filename);

// --- Checks -----------------------------------------------------------

// Every string a value holds, at any depth, with the key it sits under.
const leaves = (value, key = "") => {
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => leaves(v, k));
  }

  return [[key, String(value ?? "")]];
};

// No form of the buyer anywhere in `value`, and none of the payment's
// or Square's own marks of the buyer.
const assertNoBuyer = (value, what) => {
  for (const [key, text] of leaves(value)) {
    const found = BUYER_FORMS.find((form) => text.toLowerCase()
      .includes(String(form).toLowerCase()));

    assert.equal(found, undefined, `${what}: ${key} holds "${found}"`);
    assert.ok(!/^(?:last4|customerId|receiptUrl)$/.test(key) || !text
      || text === "null", `${what}: ${key} names the buyer's payment`);
  }
};

// What a card says, in an email or on its PDF: its code and the redeem
// page, the giver as an anonymous gifter when it is one, and its
// message, or with none the words in its place.
const assertCardWords = (said, { code, message, anonymous, what }) => {
  assert.ok(said.includes("gift-cards/redeem"), `${what}: the redeem page`);
  assert.ok(said.includes(code), `${what}: the code`);
  if (anonymous) assert.match(said, GIFTER, `${what}: the giver`);
  if (message) {
    assert.ok(said.includes(message), `${what}: the message`);

    return;
  }
  assert.match(said, RECEIVED, `${what}: a card was received`);
  assert.doesNotMatch(said, EMPTY_MESSAGE, `${what}: no empty message`);
};

// The email to a card's recipient and the card PDF on it, named as
// `subject` says, the buyer nowhere when anonymous. -> the code
const assertCardMail = (m, { subject, number, ...card }) => {
  const text = flat(m.text);
  const pdf = named(m, `gift-card-${number}.pdf`);
  const [code] = text.match(SHOWN) || [];

  assert.equal(m.subject, subject, `${card.what}: the subject`);
  assert.ok(code, `${card.what}: the code is shown`);
  assert.ok(pdf, `${card.what}: the card's PDF is attached`);

  const words = pdfWords(pdf);

  assertCardWords(text, { ...card, code, what: `${card.what}, email` });
  assertCardWords(words, { ...card, code, what: `${card.what}, PDF` });
  if (card.anonymous) {
    assertNoBuyer({ subject: m.subject, text: m.text, html: m.html, words },
      card.what);
  }

  return code;
};

// The code adds the card's whole value to the recipient's account.
const assertRedeems = async (stores, code, email, { amount, when }) => {
  const { redeemCard } = await lib();
  const answer = await redeemCard(stores, { code, email, now: when });

  assert.equal(answer && answer.status, "added", `${email}: the code works`);
  assert.equal(await credit.creditBalance(stores, email, when,
    credit.GIFT_CARD), amount, `${email}: the card's value`);
};

// The line and the card as stored: anonymous, the buyer nowhere, its
// value, message and order, by which the farm traces it.
const assertAnonymousCard = async (stores, line, { placed, message }) => {
  const { getCard } = await lib();
  const card = await getCard(stores, line.card);

  assert.equal(line.giftCard.anonymous, true, `${line.card}: the line`);
  assert.ok(card, `card ${line.card} is stored under the line's number`);
  assert.equal(card.anonymous, true, `${line.card}: anonymous`);
  assert.equal(card.amount, line.giftCard.amount, `${line.card}: value`);
  assert.equal(card.order, placed.id, `${line.card}: traced to its order`);
  assert.equal(card.message || "", message, `${line.card}: its message`);
  assertNoBuyer(card, `card ${line.card}`);
};

// The buyer's receipt for a card, with its number and order left out,
// reads word for word as the named card's.
const assertSameReceipt = (mine, theirs, what) => {
  const plain = ({ receipt, number, id }) => receipt && pdfWords(receipt)
    .replaceAll(number, "N").replaceAll(id, "O");

  assert.ok(mine.receipt, `${what}: the buyer has its receipt`);
  assert.equal(plain(mine), plain(theirs), `${what}: the receipt unchanged`);
};

// The buyer's confirmation that carries a card's receipt.
const receiptFor = (sent, number) => {
  const filename = `receipt-GC-${number}.pdf`;
  const [m] = to(sent, BUYER.email).filter((x) => named(x, filename));

  return m && named(m, filename);
};

const ANONYMOUS_LINES = [
  // By email today, with no message.
  { giftCard: {
    amount: 50, anonymous: true, by: "email", to: "Robin Example",
    email: "robin@example.com",
  } },
  // By email three days out, with a message.
  { giftCard: {
    amount: 40, anonymous: true, by: "email", to: "Lee Example",
    email: "lee@example.com", on: LATER, message: MESSAGE,
  } },
  // Printed, with no message, picked up with the order.
  { giftCard: {
    amount: 25, anonymous: true, by: "print", to: "Sam Example",
  } },
];

test("15. A buyer can send a gift card anonymously. The dialog has a " +
  "choice to send it anonymously. With it chosen, the recipient's email " +
  "and the printed card name the giver as \"an anonymous gifter\", and " +
  "neither they nor the card's record hold the buyer's name, email " +
  "address or any other detail of the buyer. A message stays optional, " +
  "as for any card, and an anonymous card with a message carries it. A " +
  "card with no message, anonymous or not, says in its place that they " +
  "have received a North Foster Farm gift card and how to redeem it. The " +
  "buyer's own receipt and order are unchanged, and the farm can still " +
  "trace the card to its order.", async (t) => {
  const logged = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => logged.push(args.join(" ")));
  }

  const { sendDueCards } = await lib();
  const stores = testStores();
  const first = outbox();
  const anonymous = await pay(stores, order(ANONYMOUS_LINES, 11_500,
    PICKUP), first.mail);
  const [robin, lee, sam] = anonymous.lines.filter((l) => l.giftCard);

  await assertAnonymousCard(stores, robin, { placed: anonymous, message: "" });
  await assertAnonymousCard(stores, lee, {
    placed: anonymous, message: MESSAGE,
  });
  await assertAnonymousCard(stores, sam, { placed: anonymous, message: "" });

  // The buyer's order is the buyer's, as for a named card.
  assert.equal(anonymous.customer.email, BUYER.email, "the order's buyer");

  // A named card with no message, from the same buyer, for comparison.
  const second = outbox();
  const kitOrder = await pay(stores, order([{ giftCard: {
    amount: 50, by: "email", to: "Kit Example", email: "kit@example.com",
  } }], 5000), second.mail);
  const [kit] = kitOrder.lines.filter((l) => l.giftCard);

  // By email today: at once, the words in place of a message.
  const [robinMail] = to(first.sent, "robin@example.com");

  assert.ok(robinMail, "today's card is sent at once");
  await assertRedeems(stores, assertCardMail(robinMail, {
    subject: ANONYMOUS_SUBJECT, number: robin.card, anonymous: true,
    message: "", what: "by email, no message",
  }), "robin@example.com", { amount: 5000, when: now });

  // The named card names its giver and says the same in place of a
  // message.
  const [kitMail] = to(second.sent, "kit@example.com");

  assert.ok(kitMail, "the named card is sent at once");
  assertCardMail(kitMail, {
    subject: NAMED_SUBJECT, number: kit.card, anonymous: false, message: "",
    what: "named, no message",
  });

  // By email with a message: on its day and not before, the message in
  // it.
  assert.equal(to(first.sent, "lee@example.com").length, 0, "not at once");

  const due = outbox();

  assert.deepEqual(await sendDueCards(stores, {
    now: at("2026-10-08", 23, 30), mail: due.mail, env,
  }), [], "not the day before");
  assert.deepEqual(await sendDueCards(stores, {
    now: at(LATER), mail: due.mail, env,
  }), [lee.card], "on its day");

  const [leeMail] = to(due.sent, "lee@example.com");

  assert.ok(leeMail, "the later card is sent on its day");
  await assertRedeems(stores, assertCardMail(leeMail, {
    subject: ANONYMOUS_SUBJECT, number: lee.card, anonymous: true,
    message: MESSAGE, what: "by email, a message",
  }), "lee@example.com", { amount: 4000, when: at(LATER) });

  // Printed: the card the farm prints names an anonymous gifter.
  const [notice] = to(first.sent, FARM)
    .filter((m) => named(m, `gift-card-${sam.card}.pdf`));

  assert.ok(notice, "the printed card's PDF goes to the farm");

  const printed = pdfWords(named(notice, `gift-card-${sam.card}.pdf`));
  const [printedCode] = printed.match(SHOWN) || [];

  assert.ok(printedCode, "the printed card shows its code");
  assertCardWords(printed, {
    code: printedCode, message: "", anonymous: true, what: "printed",
  });
  assertNoBuyer({ printed }, "the printed card");

  // The buyer's receipt reads as for the named card.
  assertSameReceipt(
    { receipt: receiptFor(first.sent, robin.card), number: robin.card,
      id: anonymous.id },
    { receipt: receiptFor(second.sent, kit.card), number: kit.card,
      id: kitOrder.id },
    "by email, no message"
  );

  // No log line holds the buyer beside an anonymous card.
  const numbers = [robin.card, lee.card, sam.card];
  const naming = logged.filter((text) => numbers
    .some((n) => text.includes(n)));

  assert.ok(naming.length > 0, "the cards are logged");
  for (const text of naming) assertNoBuyer({ text }, "a log line");
});
