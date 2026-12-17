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
});
