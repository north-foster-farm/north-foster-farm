// Criteria tests for "Gift card emails: the same "Use credit" sentence
// as the credit email" (#1158), one for each box of its "Done when"
// list. James decided the wording on "Shorten the credit email's last
// paragraph" (#1148, box 3, answer A, 2026-12-21): both gift card
// emails take the credit email's sentence.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  giftCard, giftCardAdded,
} from "../netlify/functions/lib/giftcard-mail.mjs";
import { library } from "../netlify/functions/lib/library.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";

// The sentence, word for word.
const SENTENCE = "At checkout, select \"Use credit\".";
// The recipient's sentence before it, unchanged.
const BEFORE = "Once the card is added, it's credit on your account.";
// The words the change retires.
const OLD = [
  "Check \"Use credit\" at checkout.",
  "It pays for products and delivery fees.",
];

const SITE = "https://staging--north-foster-farm.netlify.app";
const LINKS = mailLinks({ SITE_URL: SITE, URL: SITE });
const CODE = "SAMP-RXYZ-CARD-2345";

// An email's lines as its reader sees them, in text and in HTML: no
// marks, no bullets, no blank lines, entities read as their characters.
const tidy = (body) => body.split("\n")
  .map((l) => l.replace(/\*\*/g, "").replace(/^\s*[-•]\s+/, "")
    .replace(/\s+/g, " ").trim())
  .filter(Boolean);
const unescape = (html) => html.replaceAll("&nbsp;", " ")
  .replace(/&quot;|&#0*34;|&#x0*22;/gi, "\"")
  .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
  .replaceAll("&amp;", "&");
const readings = (m) => [
  ["text", tidy(m.text || "")],
  ["html", tidy(unescape((m.html || "")
    .replace(/<head\b[\s\S]*?<\/head>/gi, " ")
    .replace(/<(?:br|\/(?:p|li|tr|td|div|h\d|table))\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")))],
];

// The cards a recipient's email is built for: with a message, with
// none, from an anonymous gifter, and to the buyer's own address.
const card = (over = {}) => ({
  number: "2026-002", amount: 5000, status: "active", spent: [],
  claimed: null, voided: null,
  buyer: { name: "Bea Buyer", email: "bea@example.com" },
  recipient: { name: "Pat Example", email: "pat@example.com" },
  message: "Enjoy the eggs",
  ...over,
});
const CARDS = [
  ["a message", card()],
  ["no message", card({ message: "" })],
  ["anonymous", card({ anonymous: true, buyer: null, message: "" })],
  ["to the buyer", card({
    recipient: { name: "Bea Buyer", email: "bea@example.com" },
  })],
];

// Every line of `lines` that holds a retired sentence.
const stale = (lines) => lines.filter((l) => OLD.some((o) => l.includes(o)));

describe("gift card emails: the credit email's \"Use credit\" sentence", () => {
  it("1. The email to a card's recipient reads: At checkout, select " +
    "\"Use credit\". The old sentence and \"It pays for products and " +
    "delivery fees.\" are gone, in text and HTML", () => {
    for (const [what, c] of CARDS) {
      for (const [body, lines] of readings(giftCard(c, CODE,
        { links: LINKS }))) {
        const all = lines.join("\n");

        // It still follows the sentence before it, in one paragraph.
        assert.ok(lines.includes(`${BEFORE} ${SENTENCE}`),
          `${what} (${body}):\n${all}`);
        assert.deepEqual(stale(lines), [], `${what} (${body})`);
      }
    }
  });

  it("2. \"Your gift card is added\" reads the same sentence, in text and " +
    "HTML", () => {
    const added = [
      ["a name", { name: "Pat Example", amount: 5000, number: "2026-002",
        balance: 8000 }],
      ["no name", { name: "", amount: 2500, number: "2026-003",
        balance: 2500 }],
    ];

    for (const [what, record] of added) {
      const m = giftCardAdded(record, { links: LINKS });

      assert.equal(m.subject, "Your gift card is added", what);
      for (const [body, lines] of readings(m)) {
        assert.ok(lines.includes(SENTENCE),
          `${what} (${body}):\n${lines.join("\n")}`);
        assert.deepEqual(stale(lines), [], `${what} (${body})`);
      }
    }
  });

  it("3. The email library's gift card entries and their tests hold the " +
    "new wording", () => {
    const entry = (id) => library.find((e) => e.id === id);
    const recipient = entry("gift-card");
    const added = entry("gift-card-added");

    assert.ok(recipient && added, "both entries are in the library");
    for (const [body, lines] of readings(recipient.build(LINKS))) {
      assert.ok(lines.includes(`${BEFORE} ${SENTENCE}`),
        `gift-card (${body}):\n${lines.join("\n")}`);
    }
    for (const [body, lines] of readings(added.build(LINKS))) {
      assert.ok(lines.includes(SENTENCE),
        `gift-card-added (${body}):\n${lines.join("\n")}`);
    }

    // No gift card entry in the library carries the retired words.
    const cards = library.filter((e) => (e.tags || []).includes("gift card"));

    assert.ok(cards.length >= 2, `${cards.length} gift card entries`);
    for (const e of cards) {
      for (const [body, lines] of readings(e.build(LINKS))) {
        assert.deepEqual(stale(lines), [], `${e.id} (${body})`);
      }
    }
  });
});
