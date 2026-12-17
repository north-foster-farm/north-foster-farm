// Criteria tests for the owner's sign-off notes on the gift card cart
// (2026-12-16), the parts a unit test proves: the dialog's wording (D)
// and the words in place of Pickup or delivery (E). The rest, and what
// the page shows of both, is e2e/giftcards-ui-signoff.spec.mjs, under
// the same names.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  NO_PICKUP, giftLine, noPickup,
} from "../assets/scripts/order/lib/gift-lines.mjs";
import { sampleOrder } from "../bin/fixtures/request.mjs";
import { cardState } from "../assets/scripts/account/lib/card-state.mjs";
import { orderConfirmed } from "../netlify/functions/lib/templates.mjs";
import {
  giftCard, receivedLine,
} from "../netlify/functions/lib/giftcard-mail.mjs";
import { library } from "../netlify/functions/lib/library.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { BUYER, body, emailed, outbox, paid, to } from "./giftcard-world.mjs";

const DIALOG = readFileSync("layouts/partials/order/gift-dialog.html",
  "utf8");

// The text of the label for the field `id`: the dialog's labels hold
// words alone.
const labelFor = (id) => {
  const m = DIALOG.match(new RegExp(
    `<label[^>]*\\bfor="${id}"[^>]*>([\\s\\S]*?)</label>`
  ));

  assert.ok(m, `a label for #${id}`);

  return m[1].trim();
};

// The text of every legend in the dialog.
const legends = () => [
  ...DIALOG.matchAll(/<legend[^>]*>([\s\S]*?)<\/legend>/g),
].map((m) => m[1].trim());

const BY_EMAIL = "All items in your cart will be sent by email.";
const IN_EMAIL = "All items in your order will be sent by email.";
const OLD_EMAIL = /nothing to pick up|go(?:es)? by email/i;

// P2's words, drafts for the owner: the total before the credit, the
// credit (U+2212, as the cart writes it) and what was paid in money.
const P2 = {
  before: (d) => `Order total: ${d}`,
  credit: (d) => `Credit: −${d}`,
  paid: (d) => `Paid: ${d}`,
  covered: (d) => `Your credit covers this order: ${d}, nothing to pay.`,
};

// 2500 -> "$25", 1250 -> "$12.50".
const usd = (n) => `$${n % 100 ? (n / 100).toFixed(2) : n / 100}`;

// An email's lines as its reader sees them, in text and in HTML: no
// marks, no bullets, no blank lines.
const tidy = (body) => body.split("\n")
  .map((l) => l.replace(/\*\*/g, "").replace(/^\s*[-•]\s+/, "")
    .replace(/\s+/g, " ").trim())
  .filter(Boolean);
const readings = (m) => [
  ["text", tidy(m.text || "")],
  ["html", tidy((m.html || "").replaceAll("&nbsp;", " ")
    .replaceAll("&#39;", "'").replaceAll("&amp;", "&")
    .replace(/<(?:br|\/(?:p|li|tr|div|h\d|table))\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " "))],
];

// The lines `want`, one after another, somewhere in `lines`.
const runs = (lines, want) => lines.some((_, i) =>
  want.every((line, j) => lines[i + j] === line));

// Q: the emails' site, a staging host as James read it.
const SITE = "https://staging--north-foster-farm.netlify.app";
const HOST = new URL(SITE).host;
const Q_LINKS = mailLinks({ SITE_URL: SITE, URL: SITE });
const CODE = "SAMP-RXYZ-CARD-2345";
const escaped = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

// A card with no message, from an anonymous gifter.
const quietCard = {
  number: "2026-012", amount: 2500, status: "active", spent: [],
  claimed: null, voided: null, anonymous: true, buyer: null,
  recipient: { name: "Pat Example", email: "pat@example.com" },
  message: "",
};

// An HTML body's visible words outside its links.
const outsideLinks = (html) => html
  .replace(/<head\b[\s\S]*?<\/head>/gi, " ")
  .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
  .replace(/<a\b[\s\S]*?<\/a>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&#0*47;|&#x0*2f;/gi, "/");

// Each site address with a path an HTML body writes as plain text.
const plainAddresses = (html) => outsideLinks(html)
  .match(new RegExp(`${escaped(HOST)}/[^\\s<"]*`, "g")) || [];

// The confirmation of a delivery whose `credit` cents of credit were
// offered, used or not. -> { order, mail }
const confirmedWith = (credit, use) => {
  const order = sampleOrder({
    kind: "delivery", email: BUYER,
    pricing: { credit, ...(use ? { use: { credit: true, giftCard: true } }
      : {}) },
  });

  return { order, mail: orderConfirmed(order, {}) };
};

// An order of `n` emailed cards alone, placed and paid. -> the mail
// sent, every message
const emailedOnly = async (t, n) => {
  quiet(t);

  const stores = testStores();
  const { sent, mail } = outbox();

  await paid(stores, body(Array.from({ length: n }, () => emailed(10)),
    n * 1000, { fulfilment: null }), { mail });

  return sent;
};

describe("the gift card cart, the owner's sign-off (2026-12-16)", () => {
  it("D. In the dialog: the subheading, how it goes, change that to " +
    "delivery method. Who it's for, change that to recipient name. Their " +
    "email address, change to recipient email address. Send day. That's " +
    "fine.", () => {
    const shown = legends();

    assert.ok(shown.includes("Delivery method"), shown.join(" / "));
    assert.ok(!shown.includes("How it goes"), shown.join(" / "));
    // Both optional since T (the owner, 2026-12-16).
    assert.equal(labelFor("gift-to"), "Recipient name (optional)");
    assert.equal(labelFor("gift-email"),
      "Recipient email address (optional)");
    assert.equal(labelFor("gift-on"), "Send day");
  });

  it("E. On the order page under Pickup or delivery, the text \"Your gift " +
    "cards go by email, so there's nothing to pick up.\" (and its one-card " +
    "form) becomes, for one card or several: \"All items in your cart " +
    "will be sent by email.\"", () => {
    const one = giftLine({ amount: 100, by: "email" });

    assert.equal(NO_PICKUP.one, BY_EMAIL);
    assert.equal(NO_PICKUP.more, BY_EMAIL);
    assert.equal(noPickup([one]), BY_EMAIL);
    assert.equal(noPickup([one, one]), BY_EMAIL);
  });

  it("I. And yes, it should use consistent language or consistent wording " +
    "in the email.", async (t) => {
    for (const n of [1, 2]) {
      const sent = await emailedOnly(t, n);
      const confirmation = to(sent, BUYER)
        .find((m) => /confirmed/i.test(m.subject));

      assert.ok(confirmation, `${n}: the buyer's confirmation`);
      assert.ok(String(confirmation.text).includes(IN_EMAIL),
        `${n}: ${confirmation.text}`);
      for (const m of sent) {
        assert.doesNotMatch(String(m.text), OLD_EMAIL, `${n}: ${m.subject}`);
      }
    }
  });

  it("N. The Orders tab's gift card line says \"to NAME, sent today\" on " +
    "the day the card's email went, in the farm's time zone, and \"to " +
    "NAME, sent Wednesday, December 16\" on any later day", () => {
    const TZ = "America/New_York";
    // Sent at 23:30 Eastern on Wednesday, December 16.
    const line = { card: "2026-006", giftCard: {
      amount: 5000, by: "email", to: "Robin Example",
      email: "robin@example.com", on: "2026-12-16",
      sentAt: "2026-12-17T04:30:00.000Z",
    } };
    const read = (iso) => cardState(line, TZ, new Date(iso));

    assert.equal(read("2026-12-17T04:45:00.000Z"),
      "to Robin Example, sent today", "23:45 the same evening");
    assert.equal(read("2026-12-17T05:30:00.000Z"),
      "to Robin Example, sent Wednesday, December 16", "00:30 the next day");
    assert.equal(read("2027-01-04T15:00:00.000Z"),
      "to Robin Example, sent Wednesday, December 16", "weeks on");
  });

  it("P2. Everything looks okay, except I think the usage of credit and " +
    "the amount of credit used is still unclear.", () => {
    // Credit toward the order: total, credit and paid, which add up,
    // in place of a lone "Credit: $25".
    const part = confirmedWith(2_500, true);
    const t = part.order.totals;

    assert.ok(t.credit === 2_500 && t.total > 0, JSON.stringify(t));
    for (const [body, lines] of readings(part.mail)) {
      assert.ok(runs(lines, [
        P2.before(usd(t.total + 2_500)), P2.credit(usd(2_500)),
        P2.paid(usd(t.total)),
      ]), `toward (${body}):\n${lines.join("\n")}`);
      assert.ok(!lines.includes("Credit: $25"), `toward (${body})`);
    }

    // Covered whole: the sentence, then total and credit, no Paid.
    const whole = confirmedWith(100_000, true);
    const used = whole.order.totals.credit;

    assert.equal(whole.order.totals.total, 0);
    for (const [body, lines] of readings(whole.mail)) {
      assert.ok(runs(lines, [
        P2.covered(usd(used)), P2.before(usd(used)), P2.credit(usd(used)),
      ]), `covered (${body}):\n${lines.join("\n")}`);
      assert.ok(!lines.some((l) => /^Paid:/.test(l)), `covered (${body})`);
    }

    // No credit used: none of these lines.
    const none = confirmedWith(2_500, false);

    for (const [body, lines] of readings(none.mail)) {
      assert.ok(!lines.some((l) => /^(?:Order total|Credit|Paid):/.test(l)),
        `none (${body}):\n${lines.join("\n")}`);
    }
  });

  it("Q. The only note I have is that the link to the website where the " +
    "redemption page, that should be a hyperlink in this and all these " +
    "emails.", () => {
    const m = giftCard(quietCard, CODE, { links: Q_LINKS });
    const shown = `${HOST}/gift-cards/redeem`;
    const link = new RegExp(`<a\\b[^>]*\\bhref="${escaped(
      `${SITE}/gift-cards/redeem/`)}"[^>]*>\\s*${escaped(shown)}\\s*</a>`);

    // The address a link to the page, with no code, in its sentence.
    assert.match(m.html, link, m.html);
    assert.ok(tidy(m.html.replace(/<[^>]+>/g, " ")).join(" ")
      .replace(/\s+/g, " ").includes(receivedLine(SITE)), "the sentence");
    assert.deepEqual(plainAddresses(m.html), [], "no plain address");
    // The plain text reads as before, the address in it.
    assert.ok(tidy(m.text).join(" ").includes(
      `Add it to your account at ${shown} with the code below.`), m.text);

    // A card with a message has no such sentence.
    const said = giftCard({ ...quietCard, message: "Enjoy the eggs" }, CODE,
      { links: Q_LINKS });

    assert.ok(!said.html.includes("Add it to your account at"), "message");
  });

  it("Q, every email: no customer email writes a site address as plain " +
    "text in its HTML", () => {
    const found = [];
    const emails = [
      ...library.filter((e) => e.audience !== "farm")
        .map((e) => [e.id, e.build(Q_LINKS)]),
      ["gift-card, no message", giftCard(quietCard, CODE,
        { links: Q_LINKS })],
    ];

    assert.ok(emails.length > 10, `${emails.length} emails`);
    for (const [id, m] of emails) {
      for (const address of plainAddresses(m.html || "")) {
        found.push(`${id}: ${address}`);
      }
    }
    assert.deepEqual(found, [], found.join("\n"));
  });
});
