// The perk email's own parts (#1099, lib/perk-mail.mjs), beyond what
// test/perk-email.test.mjs holds it to: the benefits each perk gives,
// the words for several perks, and an end date.

import assert from "node:assert/strict";
import { test } from "node:test";

import { entry } from "../netlify/functions/lib/library.mjs";
import {
  perkAdded, perkBenefits,
} from "../netlify/functions/lib/perk-mail.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";

const links = mailLinks({ URL: "https://x" });

test("each benefit comes from what the perks do, listed once", () => {
  assert.deepEqual(perkBenefits(["free-delivery"]), ["Free delivery"]);
  assert.deepEqual(perkBenefits(["minimum-waived", "free-delivery"]),
    ["Free delivery", "No minimum on delivery orders"]);
  assert.deepEqual(perkBenefits(["family"]), ["Family pricing on all " +
    "products", "Free delivery", "No minimum on delivery orders"]);
  assert.deepEqual(perkBenefits(["nonsense"]), []);
});

test("several perks are named together, in the plural", () => {
  const m = perkAdded([{ type: "friends" }, { type: "free-delivery" },
    { type: "minimum-waived" }], { name: "Pat", links });

  assert.equal(m.subject, "We added perks to your account");
  assert.ok(m.text.includes("We added the Friends and family, Free " +
    "delivery, and No delivery minimum perks to your account. Together " +
    "they entitle you to:"), m.text);
  assert.match(perkAdded([{ type: "friends" }, { type: "family" }],
    { links }).text, /the Friends and family and Family perks/);
});

test("a perk with a last day says so", () => {
  const m = perkAdded([{ type: "free-delivery", end: "2027-03-03" }],
    { links });

  assert.match(m.text, /^Hi,$/m);
  assert.match(m.text, /The Free delivery perk lasts through March 3, 2027\./);
  assert.match(m.text, /^Go to your account: https:\/\/x\/account\/$/m);
  assert.match(m.text, /^Browse our catalog: https:\/\/x\/order\/$/m);
});

test("the staging library holds the perk email, waiting on James", () => {
  const e = entry("perk-added");

  assert.equal(e.approval, "to approve");
  assert.match(e.note, /2026-12-17/);
  assert.equal(e.build(links).subject, "We added a perk to your account");
  assert.ok(entry("perks-added"));
});
