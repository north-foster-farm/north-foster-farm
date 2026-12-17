// Criteria tests for the owner's sign-off note on the gift card
// receipt (2026-12-16, R): every fact it held, on the customer's
// packing slip's page, naming nobody, attached as before.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";

import { NO_EXPIRY } from "../netlify/functions/lib/giftcard-mail.mjs";
import {
  paidBy, receiptAttachment, receiptPdf,
} from "../netlify/functions/lib/giftcard-receipt.mjs";
import {
  SLIP_THANKS, slipAddress, slipContacts,
} from "../netlify/functions/lib/packing.mjs";

// A card sold at 10:30 PM on December 16 on the farm's clock, already
// December 17 in UTC. The record holds cents.
const CARD = {
  receipt: "GC-2026-010", number: "2026-010", amount: 2500,
  soldAt: "2026-12-17T03:30:00.000Z", state: "RI",
  payment: { brand: "VISA", last4: "1111" },
};

// The same card with a buyer and a recipient on it, named and not.
const PEOPLE = {
  buyer: { name: "Bea Buyer", email: "bea.buyer@example.com" },
  recipient: { name: "Robin Recipient", email: "robin.r@example.com" },
  message: "Happy holidays from Bea",
};
const NAMED = { ...CARD, ...PEOPLE, anonymous: false };
const ANONYMOUS = { ...CARD, ...PEOPLE, anonymous: true };
const NAME_PARTS = ["Bea", "Buyer", "bea.buyer", "Robin", "Recipient",
  "robin.r", "example.com", "Happy holidays"];

// A PDF string literal's text: its escapes undone, octal as Latin-1.
const unescaped = (s) => s.replace(/\\([0-7]{1,3}|.)/gs, (_, e) =>
  (/^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8))
    : ({ n: "\n", r: "\r", t: "\t" })[e] || e));

// Each content stream's operators, inflated where deflated. Font files
// and pictures are left out.
const contentsOf = (bytes) => {
  const raw = bytes.toString("latin1");
  const out = [];

  for (const found of raw.matchAll(/(?<!end)stream\r?\n/g)) {
    const start = found.index + found[0].length;
    const dict = raw.slice(raw.lastIndexOf("obj", found.index), found.index);
    const data = raw.slice(start, raw.indexOf("endstream", start));

    if (/\/FontFile|\/Length[123]\b|\/Subtype\s*\/Image/.test(dict)) continue;
    out.push(/FlateDecode/.test(dict)
      ? inflateSync(Buffer.from(data, "latin1")).toString("latin1") : data);
  }

  return out;
};

// The words a PDF shows, in the order it draws them, each with the
// height it sits at (a larger y is higher on the page).
const shown = (bytes) => contentsOf(bytes).flatMap((ops) => [
  ...ops.matchAll(/(-?[\d.]+) (-?[\d.]+) Td \(((?:\\.|[^\\)])*)\) Tj/gs),
].map(([, x, y, s]) => ({ x: Number(x), y: Number(y), text: unescaped(s) })));

const words = (bytes) => shown(bytes).map((p) => p.text);

// Where `run` appears in `list` as consecutive pieces, or -1.
const runAt = (list, run) => list.findIndex((_, i) =>
  run.every((w, j) => list[i + j] === w));

const assertRun = (list, run, what) => assert.ok(runAt(list, run) >= 0,
  `${what}: ${JSON.stringify(run)} in\n${list.join("\n")}`);

// The pieces, from `i`, that read `sentence` when joined by spaces.
const sentenceFrom = (pieces, sentence) => {
  for (let i = 0; i < pieces.length; i += 1) {
    const run = [];

    for (let j = i; j < pieces.length; j += 1) {
      run.push(pieces[j]);

      const read = run.map((p) => p.text.trim()).join(" ");

      if (read === sentence) return run;
      if (!sentence.startsWith(read)) break;
    }
  }

  return [];
};

describe("the gift card receipt, signed off (2026-12-16)", () => {
  it("R1. \"the value is reads as 25 what cents, not $25. So that's not " +
    "correct.\" Every fact stays: receipt and card number, the value in " +
    "whole dollars, the day and state of sale, how it was paid, and the " +
    "no-expiry line", () => {
    const list = words(receiptPdf(CARD));
    const text = list.join(" ").replace(/\s+/g, " ");

    assert.equal(paidBy(CARD.payment), "Visa ending in 1111");
    for (const fact of ["GC-2026-010", "2026-010", "$25",
      "December 16, 2026", "Rhode Island", "Visa ending in 1111",
      NO_EXPIRY]) {
      assert.ok(text.includes(fact), `${fact} in: ${text}`);
    }
    assert.ok(!text.includes("$0.25"), `no $0.25 in: ${text}`);
    assert.ok(!text.includes("December 17"), "the farm's clock, not UTC");
  });

  it("R2. \"It should match the other PDFs that we're generating from " +
    "the application... the packing slips... that's the styling, the " +
    "page styling that we want to mimic for any receipt that goes with " +
    "a gift card.\"", () => {
    const bytes = receiptPdf(CARD);
    const pieces = shown(bytes);
    const list = pieces.map((p) => p.text);
    const raw = bytes.toString("latin1");

    // The slip's typeface, embedded.
    assert.match(raw, /\/BaseFont \/Aller-Bold/, "the slip's Aller");
    assert.match(raw, /\/FontFile2/, "embedded");

    // The slip's header, "Receipt" and its number where "Order" and
    // the order's id are.
    assertRun(list, ["Receipt", "GC-2026-010"], "the header");
    assert.ok(!list.includes("Order"), "no Order label");

    // The title, the badge and the paid line.
    for (const piece of ["Gift card receipt", "PAID",
      "Paid by Visa ending in 1111. Thank you!"]) {
      assert.ok(list.includes(piece), `${piece} in\n${list.join("\n")}`);
    }

    // Two columns under the slip's small upper-case labels.
    assertRun(list, ["GIFT CARD", "No. 2026-010", "Value: $25"],
      "the card's column");
    assertRun(list, ["SALE", "Sold December 16, 2026",
      "State of sale: Rhode Island"], "the sale's column");

    // The slip's item table, its head and one line.
    assertRun(list, ["Qty", "Item", "Price", "Amount"], "the table's head");
    assertRun(list, ["1", "Gift card No. 2026-010", "$25", "$25"],
      "the card's line");

    // The slip's ledger.
    const ledger = ["Subtotal", "$25", "Total", "$25",
      "Paid by Visa ending in 1111", "-$25", "Due", "$0"];

    assertRun(list, ledger, "the ledger");

    // The no-expiry line under the ledger.
    const due = pieces[runAt(list, ledger) + 6];
    const noExpiry = sentenceFrom(pieces, NO_EXPIRY);

    assert.ok(noExpiry.length, `the no-expiry line in\n${list.join("\n")}`);
    for (const p of noExpiry) {
      assert.ok(p.y < due.y, `"${p.text}" (y ${p.y}) under Due (y ${due.y})`);
    }

    // The slip's footer.
    for (const piece of [SLIP_THANKS, slipContacts(), ...slipAddress()]) {
      assert.ok(list.includes(piece), `footer: ${piece}`);
    }
  });

  it("R3. The receipt names nobody: no buyer's or recipient's name or " +
    "email address, so an anonymous card's receipt reads as any other",
  () => {
    const named = words(receiptPdf(NAMED));
    const text = named.join(" ");

    for (const part of NAME_PARTS) {
      assert.ok(!text.includes(part), `no ${part} in: ${text}`);
    }
    assert.deepEqual(words(receiptPdf(ANONYMOUS)), named,
      "the anonymous card's receipt reads as the named one's");
    assert.deepEqual(words(receiptPdf(CARD)), named,
      "and as a card's with nobody on it");
  });

  it("R4. The attachment is still receipt-GC-<number>.pdf, " +
    "application/pdf, base64, one page", () => {
    const a = receiptAttachment(CARD);
    const bytes = Buffer.from(a.content, "base64");
    const raw = bytes.toString("latin1");

    assert.equal(a.filename, "receipt-GC-2026-010.pdf");
    assert.equal(a.contentType, "application/pdf");
    assert.equal(bytes.toString("base64"), a.content, "base64");
    assert.equal(raw.slice(0, 5), "%PDF-");
    assert.equal(raw.match(/\/Type \/Page\b(?!s)/g).length, 1, "one page");
    assert.match(raw, /\/Count 1\b/, "one page in the tree");
  });
});
