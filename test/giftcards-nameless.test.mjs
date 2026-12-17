// Criteria tests for the owner's sign-off note on gift cards that name
// nobody (2026-12-16, T): a card's recipient name and email address
// may both be left out, printed or emailed. An emailed card with no
// address goes to its buyer. What the dialog shows is
// e2e/giftcards-ui-signoff.spec.mjs, T4.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { cardState } from "../assets/scripts/account/lib/card-state.mjs";
import {
  cardWhere, readGiftLine,
} from "../assets/scripts/order/lib/gift-lines.mjs";
import { recipientError } from "../assets/scripts/order/lib/gift-plain.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { getCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  BUYER, FARM, SKU, body, cardLines, emailed, flat, item, named, outbox,
  paid, pdfText, printed, to,
} from "./giftcard-world.mjs";

const OWNER = "it should be possible to omit the recipient name and email " +
  "address for printed gift cards so that someone is able to essentially " +
  "send themselves a gift card and then give it to someone with no name " +
  "on it... actually, I changed my mind, emailed cards should also allow " +
  "name/email to be omitted";

const CAPS = { min: 1, max: 500 };
const TZ = "America/New_York";
const DAY = "2026-10-06";
const now = instant(DAY, 9, 0, TZ);

const read = (giftCard) => readGiftLine({ giftCard },
  { now, timeZone: TZ, caps: CAPS });

const EMAILED = {
  amount: 25, by: "email", to: "Robin Example", email: "robin@example.com",
};
const PRINTED = { amount: 25, by: "print" };
const LINK = "Sam www.example.com";
const GONE = "Enter the recipient's name.";
const BLANKS = [["absent", undefined], ["empty", ""], ["blank", "   "]];

// The card as given, with `field` absent or set.
const without = (card, field, value) => {
  const rest = Object.fromEntries(Object.entries(card)
    .filter(([key]) => key !== field));

  return value === undefined ? rest : { ...rest, [field]: value };
};

// Taken, or the test stops here. -> the line's giftCard
const kept = (card, what) => {
  const got = read(card);

  assert.equal(got.error, undefined, `${what}: ${got.error}`);

  return got.line.giftCard;
};

describe("a card that names nobody (2026-12-16)", () => {
  it(`T1. "${OWNER}": the dialog's rules take a card with no name, and ` +
    "an emailed one with no email address", () => {
    for (const [what, value] of BLANKS) {
      // No name, printed or emailed.
      assert.equal(kept(without(PRINTED, "to", value), `printed, ${what}`)
        .to, "", `printed, ${what}: no name kept`);
      assert.equal(kept(without(EMAILED, "to", value), `emailed, ${what}`)
        .to, "", `emailed, ${what}: no name kept`);

      // No email address, named or not.
      assert.equal(kept(without(EMAILED, "email", value),
        `no address, ${what}`).email, "", `no address, ${what}`);

      const neither = kept(without(without(EMAILED, "to", value), "email",
        value), `neither, ${what}`);

      assert.deepEqual([neither.to, neither.email], ["", ""],
        `neither, ${what}`);
    }

    // An address typed that is none, and the send day: refused as today.
    assert.equal(read({ ...EMAILED, email: "robin" }).field, "email");
    assert.ok(read({ ...EMAILED, email: "robin" }).error, "its words");
    assert.equal(read({ ...EMAILED, to: "", email: "", on: "2026-10-05" })
      .field, "on", "a send day before today");

    // A name given: kept, and held to today's rules.
    assert.equal(kept({ ...PRINTED, to: "  Sam Example " }, "named").to,
      "Sam Example", "trimmed");
    for (const card of [{ ...PRINTED, to: LINK }, { ...EMAILED, to: LINK }]) {
      assert.deepEqual(read(card), { field: "to", error: recipientError(LINK) },
        `${card.by}: a link`);
    }
    assert.deepEqual(read({ ...PRINTED, to: "North Foster Farm" }),
      { field: "to", error: recipientError("North Foster Farm") },
      "the farm's name");

    // Too long: cut as today, the same either way.
    const long = "S".repeat(140);

    assert.equal(kept({ ...PRINTED, to: long }, "long").to,
      kept({ ...EMAILED, to: long }, "long").to, "as an emailed one");

    // The old refusal is gone from the dialog's rules and its page.
    for (const file of ["assets/scripts/order/lib/gift-lines.mjs",
      "assets/scripts/order/form/gift-dialog.js",
      "layouts/partials/order/gift-dialog.html"]) {
      assert.ok(!readFileSync(file, "utf8").includes(GONE), file);
    }
  });

  it(`T2. "${OWNER}": a card with no name reads by its address, or ` +
    "\"printed\"", () => {
    const robin = { ...EMAILED, on: DAY };
    const address = { ...robin, to: "" };

    assert.equal(cardWhere(robin, DAY),
      "to Robin Example (robin@example.com) by email today", "as today");
    assert.equal(cardWhere(address, DAY), "to robin@example.com by email " +
      "today");
    assert.equal(cardWhere({ by: "print", to: "" }, DAY), "printed");
    assert.equal(cardWhere({ by: "print" }, DAY), "printed", "no to at all");
    assert.equal(cardWhere({ by: "print", to: "", anonymous: true }, DAY),
      "printed, from an anonymous gifter");
    assert.equal(cardWhere({ by: "print", to: "Sam Example" }, DAY),
      "printed for Sam Example", "named, as today");

    const line = (giftCard) => ({
      giftCard: { amount: 2500, ...giftCard }, card: "2026-010",
    });
    const later = { on: "2026-10-09" };
    const sent = { sentAt: now.toISOString() };
    const asNamed = (giftCard) => cardState(line({ ...robin, ...giftCard }),
      TZ, now).replace("Robin Example", "robin@example.com");

    assert.match(asNamed(later), /^to robin@example\.com, by email on /);
    assert.equal(cardState(line({ ...address, ...later }), TZ, now),
      asNamed(later), "by email on its day");
    assert.match(asNamed(sent), /^to robin@example\.com, sent /);
    assert.equal(cardState(line({ ...address, ...sent }), TZ, now),
      asNamed(sent), "sent");
    assert.equal(cardState(line({ by: "print", to: "" }), TZ, now),
      "printed");
    assert.equal(cardState(line({ by: "print" }), TZ, now), "printed",
      "no to at all");
    assert.equal(cardState(line({ by: "print", to: "Sam Example" }), TZ, now),
      "printed for Sam Example", "named, as today");
  });

  it(`T3. "${OWNER}": a printed card with no name, the order placed and ` +
    "paid, the card naming nobody, its PDF with no For line, and the " +
    "emails reading \"printed\"", async (t) => {
    quiet(t);

    const stores = testStores();
    const { sent, mail } = outbox();
    const order = await paid(stores, body([item(SKU), printed(25, {
      to: "",
    })], 5_500), { mail });
    const [line] = cardLines(order);
    const number = line.card;
    const card = await getCard(stores, number);

    assert.ok(number, "the card has its number");
    assert.ok(card, `card ${number} is stored`);
    assert.ok(!card.recipient || !card.recipient.name,
      `the card names no recipient: ${JSON.stringify(card.recipient)}`);

    // The farm's notice: its line, and the card's PDF to print.
    const notice = to(sent, FARM).find((m) => /^New order/.test(m.subject));
    const pdf = named(notice, `gift-card-${number}.pdf`);

    assert.ok(notice, "the farm's notice was sent");
    assert.ok(pdf, "the card's PDF is on the notice");
    assert.ok(pdfText(pdf).includes(number), "the PDF is the card's");
    assert.ok(!/\bFor:/.test(pdfText(pdf)), `no For line: ${pdfText(pdf)}`);
    assert.ok(flat(notice.text).includes(`Gift card No. ${number}, ` +
      "printed ($25)"), `the notice: ${notice.text}`);
    assert.ok(!flat(notice.text).includes("printed for"), "no for");

    // The buyer's confirmation.
    const confirmation = to(sent, BUYER)
      .find((m) => /confirmed/i.test(m.subject));
    const said = flat(confirmation && confirmation.text);

    assert.ok(confirmation, "the buyer's confirmation was sent");
    assert.match(said, new RegExp(`Gift card No\\. ${number}, \\$25, ` +
      "printed(?! for)"), `the confirmation: ${said}`);
    assert.ok(!said.includes("printed for"), "no for");
  });

  it(`T3. "${OWNER}": an emailed card with no name and no address goes ` +
    "to its buyer, opening \"Hi,\", its PDF with no For line",
  async (t) => {
    quiet(t);

    const stores = testStores();
    const { sent, mail } = outbox();
    const order = await paid(stores, body([emailed(25, {
      to: "", email: "",
    })], 2_500, { fulfilment: null }), { mail });
    const buyer = order.customer.email;
    const [line] = cardLines(order);
    const number = line.card;
    const card = await getCard(stores, number);

    assert.equal(buyer, BUYER, "the buyer's address");
    assert.ok(number, "the card has its number");
    assert.equal(line.giftCard.email, buyer, "the line carries the buyer's");
    assert.ok(card, `card ${number} is stored`);
    assert.equal(card.recipient && card.recipient.email, buyer,
      `the record's address: ${JSON.stringify(card.recipient)}`);
    assert.ok(!card.recipient.name, "and no name");

    // The card's email, to the buyer.
    const gift = to(sent, buyer)
      .find((m) => named(m, `gift-card-${number}.pdf`));
    // Its body's first line, under the heading its subject repeats.
    const [first] = String(gift && gift.text).split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .filter((l) => l && l !== (gift && gift.subject));
    const pdf = named(gift, `gift-card-${number}.pdf`);

    assert.ok(gift, "the card went to the buyer's address");
    assert.equal(first, "Hi,", `it opens "Hi,": ${gift.text}`);
    assert.ok(!/\bFor:/.test(pdfText(pdf)), `no For line: ${pdfText(pdf)}`);

    // The buyer's confirmation.
    const confirmation = to(sent, buyer)
      .find((m) => /confirmed/i.test(m.subject));

    assert.ok(confirmation, "the buyer's confirmation was sent");
    assert.ok(flat(confirmation.text).includes(`Gift card No. ${number}, ` +
      `$25, to ${buyer} by email today`), `the confirmation: ${
      confirmation.text}`);
  });
});
