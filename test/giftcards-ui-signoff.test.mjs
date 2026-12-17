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
import { cardState } from "../assets/scripts/account/lib/card-state.mjs";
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
    assert.equal(labelFor("gift-to"), "Recipient name");
    assert.equal(labelFor("gift-email"), "Recipient email address");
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
});
