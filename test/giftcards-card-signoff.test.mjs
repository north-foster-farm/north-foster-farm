// Criteria tests for the owner's sign-off note on the gift card PDF
// (2026-12-16, S): the one card looks like the certificate sent for
// card 2026-001, in Montserrat, with what a holder needs under it, and
// the market sheet stays as it is.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";

import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { signature } from "../netlify/functions/lib/card-assets.mjs";
import {
  NO_EXPIRY, redeemUrl,
} from "../netlify/functions/lib/giftcard-mail.mjs";
import { cardPdf, sheetPdf } from "../netlify/functions/lib/giftcard-pdf.mjs";
import {
  cardBalance, shownCode,
} from "../netlify/functions/lib/giftcard-records.mjs";
import { qrArt } from "../netlify/functions/lib/qr.mjs";
import { mark, wordmark } from "../netlify/functions/lib/slip-assets.mjs";

// A site whose host differs from the certificate's printed address.
const SITE = "https://farm.example";
const HOST = "farm.example";
const CODE = "RXYZ-CARD-2345-SAMP";
const MESSAGE = "Enjoy the eggs this winter";
const SIGNATURE_JPG = new URL("../assets/images/gift-card-signature.jpg",
  import.meta.url);

const BUYER = { name: "Bea Buyer", email: "bea.buyer@example.com" };
const RECIPIENT = { name: "Robin Recipient", email: "robin.r@example.com" };

// A sold card as the store holds it, with the sale's facts beside it.
const sold = (over = {}) => ({
  number: "2026-010", amount: 2500, status: "active", spent: [],
  claimed: null, voided: null, buyer: BUYER, recipient: RECIPIENT,
  message: MESSAGE, anonymous: false, order: "NFF-2612-K3WM",
  receipt: "GC-2026-010", price: 2500,
  payment: { brand: "VISA", last4: "1111" },
  ...over,
});

// A blank card for the market, as the store holds one.
const blank = (n) => ({
  number: `2026-${String(100 + n).padStart(3, "0")}`, amount: 0,
  status: "blank", spent: [], claimed: null, voided: null,
});

// A PDF string literal's text: its escapes undone, octal as Latin-1.
const unescaped = (s) => s.replace(/\\([0-7]{1,3}|.)/gs, (_, e) =>
  (/^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8))
    : ({ n: "\n", r: "\r", t: "\t" })[e] || e));

// Each object's body by its number.
const objectsOf = (raw) => Object.fromEntries([
  ...raw.matchAll(/(?:^|\n)(\d+) 0 obj\s*([\s\S]*?)endobj/g),
].map(([, id, body]) => [id, body]));

// Each content stream's operators, inflated where deflated. Font files
// and pictures are left out.
const contentsOf = (raw) => {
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

// Each font resource's name ("F3") to its /BaseFont ("Aller-Bold").
const fontNames = (raw) => {
  const objects = objectsOf(raw);
  const names = {};

  for (const [, inner] of raw.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) {
    for (const [, name, id] of inner.matchAll(/\/(\w+)\s+(\d+) 0 R/g)) {
      const base = /\/BaseFont\s*\/([^\s/<>[\]]+)/.exec(objects[id] || "");

      if (base) names[name] = base[1];
    }
  }

  return names;
};

const TOKEN = new RegExp([
  String.raw`\/(\w+)\s+-?[\d.]+\s+Tf`,
  String.raw`(-?[\d.]+)\s+(-?[\d.]+)\s+Td`,
  String.raw`\(((?:\\[\s\S]|[^\\)])*)\)\s*Tj`,
  String.raw`\[((?:\\[\s\S]|[^\\\]])*)\]\s*TJ`,
].join("|"), "g");

// The words a PDF shows, in the order it draws them, each with its
// face and the height it sits at (a larger y is higher on the page).
const read = (bytes) => {
  const raw = bytes.toString("latin1");
  const names = fontNames(raw);
  const pieces = [];

  for (const ops of contentsOf(raw)) {
    let face = "";
    let x = 0;
    let y = 0;

    for (const m of ops.matchAll(TOKEN)) {
      if (m[1]) face = names[m[1]] || m[1];
      else if (m[2] !== undefined) [x, y] = [Number(m[2]), Number(m[3])];
      else {
        const text = m[4] !== undefined ? unescaped(m[4])
          : [...m[5].matchAll(/\(((?:\\[\s\S]|[^\\)])*)\)/g)]
            .map(([, s]) => unescaped(s)).join("");

        pieces.push({ face, x, y, text });
      }
    }
  }

  return { raw, ops: contentsOf(raw).join("\n"), pieces };
};

// The pieces that read `sentence` when joined by spaces, or [].
const sentence = (pieces, words) => {
  for (let i = 0; i < pieces.length; i += 1) {
    const run = [];

    for (let j = i; j < pieces.length; j += 1) {
      run.push(pieces[j]);

      const said = run.map((p) => p.text.trim()).join(" ");

      if (said === words) return run;
      if (!words.startsWith(said)) break;
    }
  }

  return [];
};

const piece = (pieces, text) => pieces.find((p) => p.text === text);
const listed = (pieces) => pieces.map((p) => `${p.text} [${p.face}]`)
  .join("\n");

// The pieces for each of `texts`, each whole or as a wrapped sentence;
// fails naming the one that is missing.
const found = (pieces, texts, what) => texts.flatMap((text) => {
  const run = piece(pieces, text) ? [piece(pieces, text)]
    : sentence(pieces, text);

  assert.ok(run.length, `${what}: "${text}" in\n${listed(pieces)}`);

  return run;
});

const CERTIFICATE = ["NORTHFOSTERFARM.COM", "GIFT CARD", "REDEEMABLE FOR:",
  "$25", "NO. 2026-010"];
const ADD_IT = `Add it to your account at ${HOST}/gift-cards/redeem, or ` +
  "scan the QR code.";
const body = (card) => [
  `For: ${RECIPIENT.name}`, MESSAGE, "Gift card code", shownCode(CODE),
  ADD_IT, NO_EXPIRY,
].filter((t) => t !== MESSAGE || card.message);

describe("the gift card PDF, signed off (2026-12-16)", () => {
  it("S1. \"there's already an existing gift card design. It's what we " +
    "used for the original gift card, twenty twenty six zero zero one... " +
    "I want that to be how all the gift cards that we mail and print " +
    "look.\" One Letter page, the certificate block at its top", () => {
    const card = sold();
    const { raw, ops, pieces } = read(cardPdf(card, CODE, { site: SITE }));

    assert.equal(raw.match(/\/Type\s*\/Page\b(?!s)/g).length, 1, "one page");
    assert.match(raw, /\/MediaBox\s*\[0 0 612 792\]/, "US Letter");
    assert.equal(dollars(cardBalance(card)), "$25");

    const top = found(pieces, CERTIFICATE, "the certificate");
    const under = found(pieces, body(card), "under it");

    assert.ok(ops.includes(mark.ops), "the hen, from slip-assets.mjs");
    assert.ok(ops.includes(wordmark.ops), "the wordmark, from slip-assets");
    for (const p of top) {
      assert.ok(under.every((q) => p.y > q.y),
        `"${p.text}" (y ${p.y}) above the holder's words`);
    }
  });

  it("S1, the value: \"the card's balance in whole dollars\", what is " +
    "left on it", () => {
    const card = sold({ amount: 5000, spent: [{ amount: 2500 }] });
    const { pieces } = read(cardPdf(card, CODE, { site: SITE }));

    assert.equal(cardBalance(card), 2500);
    found(pieces, ["$25"], "the balance");
    assert.ok(!piece(pieces, "$50"), "not the value it was sold for");
  });

  it("S2. \"the gift card the thing that a customer receives should " +
    "match very, very closely with the gift card styling of order " +
    "2026-001.\" Montserrat, embedded, and Aller under the certificate",
  () => {
    const card = sold();
    const { raw, pieces } = read(cardPdf(card, CODE, { site: SITE }));

    assert.match(raw, /\/BaseFont\s*\/[^\s/]*Montserrat-SemiBold/,
      "Montserrat SemiBold");
    assert.match(raw, /\/BaseFont\s*\/[^\s/]*Montserrat-BlackItalic/,
      "Montserrat Black Italic");
    assert.match(raw, /\/FontFile2/, "embedded");

    for (const p of found(pieces, CERTIFICATE, "the certificate")) {
      assert.match(p.face, /Montserrat/, `"${p.text}" in Montserrat`);
    }
    for (const p of found(pieces, body(card)
      .filter((t) => t !== shownCode(CODE)), "under it")) {
      assert.match(p.face, /Aller/, `"${p.text}" in Aller`);
    }
  });

  it("S3. Under the certificate, what a holder needs to use it, as " +
    "today", () => {
    const words = (card) => read(cardPdf(card, CODE, { site: SITE })).pieces;
    const named = sold();
    const ops = read(cardPdf(named, CODE, { site: SITE })).ops;

    found(words(named), body(named), "a named card with a message");
    assert.ok(ops.includes(qrArt(redeemUrl(SITE, CODE)).ops),
      "a QR of the redeem page with the code");

    // The words in place of a message, and an anonymous card's forms.
    found(words(sold({ message: "" })), [
      "You've received a North Foster Farm gift card from Bea Buyer.",
    ], "no message");
    found(words(sold({ message: "", anonymous: true })), [
      "You've received a North Foster Farm gift card from an anonymous " +
        "gifter.",
    ], "anonymous, no message");
    found(words(sold({ anonymous: true })), [
      `From an anonymous gifter: ${MESSAGE}`,
    ], "anonymous, with a message");

    // No recipient named, no For line.
    const nobody = words(sold({ recipient: { email: RECIPIENT.email } }));

    assert.ok(!nobody.some((p) => p.text.startsWith("For:")),
      `no For line in\n${listed(nobody)}`);
  });

  it("S4. The card shows no price beyond its value, no payment details " +
    "and no email address of anyone", () => {
    for (const card of [sold(), sold({ anonymous: true }),
      sold({ amount: 5000, spent: [{ amount: 2500 }] })]) {
      const { pieces } = read(cardPdf(card, CODE, { site: SITE }));
      const text = pieces.map((p) => p.text).join(" ");

      assert.deepEqual(text.match(/\$\s*[\d,.]+/g), ["$25"],
        `one amount, the balance: ${text}`);
      for (const word of ["Visa", "VISA", "1111", "ending in", "Paid",
        "GC-2026-010", "NFF-2612-K3WM", "@"]) {
        assert.ok(!text.includes(word), `no ${word} in: ${text}`);
      }
    }
  });

  it("S5. \"Include signature\": the owner's signature, a JPEG, drawn " +
    "once over the rule it sits on", () => {
    const card = sold();
    const { raw, ops, pieces } = read(cardPdf(card, CODE, { site: SITE }));
    const jpeg = Buffer.from(signature || "", "base64");

    assert.equal(typeof signature, "string", "card-assets.mjs's signature");
    assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "a JPEG");
    assert.ok(jpeg.equals(readFileSync(SIGNATURE_JPG)),
      "the one in assets/images/gift-card-signature.jpg");

    const images = Object.values(objectsOf(raw))
      .filter((o) => /\/Subtype\s*\/Image/.test(o));

    assert.equal(images.length, 1, "one image");
    assert.match(images[0], /\/Filter\s*\/DCTDecode/, "held as a JPEG");

    const drawn = [...ops.matchAll(new RegExp(String.raw`(-?[\d.]+) 0 0 ` +
      String.raw`(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) cm\s*\/\w+ Do`, "g"))]
      .map((m) => m.slice(1, 5).map(Number));

    assert.equal(drawn.length, 1, "drawn once");

    // A short level rule under the amount, above the holder's words,
    // and the signature over it: across it, its top above the rule,
    // its foot no further above the rule than its own height.
    const amount = piece(pieces, "$25");
    const holder = Math.max(...found(pieces, body(card), "under it")
      .map((p) => p.y));
    const rules = [...ops.matchAll(new RegExp(String.raw`(-?[\d.]+) ` +
      String.raw`(-?[\d.]+) m (-?[\d.]+) (-?[\d.]+) l\s+S`, "g"))]
      .map((m) => m.slice(1, 5).map(Number))
      .filter(([x1, y1, x2, y2]) => y1 === y2 && Math.abs(x2 - x1) < 306
        && y1 < amount.y && y1 > holder);
    const [[w, h, x, y]] = drawn;

    assert.ok(rules.length, `a signature rule in\n${ops.slice(0, 4000)}`);
    assert.ok(rules.some(([x1, ry, x2]) => x < Math.max(x1, x2)
      && x + w > Math.min(x1, x2) && y + h > ry && y < ry + h),
    `the signature (${[x, y, w, h]}) over a rule (${rules.join(" | ")})`);
  });

  it("S7. \"The gift card's dimensions should fit on an 8.5 by 11 sheet " +
    "of paper... It doesn't need to be printed in landscape... the user " +
    "cuts it out, or whoever gets it cuts it out.\"", () => {
    const card = sold();
    const { raw, ops, pieces } = read(cardPdf(card, CODE, { site: SITE }));

    assert.equal(raw.match(/\/Type\s*\/Page\b(?!s)/g).length, 1, "one page");
    assert.match(raw, /\/MediaBox\s*\[0 0 612 792\]/, "Letter, portrait");

    // The bordered boxes: stroked rectangles, x y w h (y their foot).
    const boxes = [...ops.matchAll(new RegExp(String.raw`(-?[\d.]+) ` +
      String.raw`(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) re\s+S`, "g"))]
      .map((m) => m.slice(1, 5).map(Number))
      .filter(([, , w, h]) => w > 200 && h > 40)
      .sort((a, b) => (b[1] + b[3]) - (a[1] + a[3]));
    const near = (a, b) => Math.abs(a - b) <= 0.02;

    assert.equal(boxes.length, 2, `two bordered boxes: ${boxes.join(" | ")}`);

    const [cert, holder] = boxes;

    for (const [x, y, w, h] of boxes) {
      assert.ok(x >= 36 && x + w <= 576, `inside the side margins: ${x} ${w}`);
      assert.ok(y >= 36 && y + h <= 756, `inside top and foot: ${y} ${h}`);
    }
    assert.ok(near(cert[0], holder[0]) && near(cert[2], holder[2]),
      `the same left and right edges: ${cert} | ${holder}`);
    assert.ok(near(holder[1] + holder[3], cert[1]),
      `the holder's box starts where the certificate ends: ${cert} | ${
        holder}`);

    // The holder's part inside the second box: its words and its QR.
    const [hx, hy, hw, hh] = holder;
    const inside = (x, y) => x >= hx && x <= hx + hw && y >= hy
      && y <= hy + hh;

    for (const p of found(pieces, body(card), "the holder's part")) {
      assert.ok(inside(p.x, p.y), `"${p.text}" (${p.x}, ${p.y}) inside`);
    }
    assert.ok(inside(piece(pieces, shownCode(CODE)).x,
      piece(pieces, shownCode(CODE)).y), "the code inside");

    const qr = qrArt(redeemUrl(SITE, CODE)).ops;
    const before = ops.slice(0, ops.indexOf(qr));
    const [, tx, ty] = [...before.matchAll(new RegExp(
      String.raw`-?[\d.]+ 0 0 -?[\d.]+ (-?[\d.]+) (-?[\d.]+) cm`, "g"))].at(-1)
      || [];

    assert.ok(ops.includes(qr) && inside(Number(tx), Number(ty)),
      `the QR's corner (${tx}, ${ty}) inside`);
  });

  it("S6. The market sheet is unchanged: eight cards to a page in " +
    "today's look and wording", () => {
    const cards = Array.from({ length: 9 }, (_, i) => blank(i));
    const codes = cards.map((_, i) => `RXYZ-CARD-2345-SAM${"ABCDEFGHJ"[i]}`);
    const { raw, pieces } = read(sheetPdf(cards, codes, { site: SITE }));

    assert.match(raw, /\/Count 2\b/, "nine cards on two pages");
    assert.doesNotMatch(raw, /Montserrat/, "no Montserrat on the sheet");
    for (const [i, card] of cards.entries()) {
      found(pieces, [`Card number: ${card.number}`, shownCode(codes[i])],
        `card ${card.number}`);
    }
    for (const text of ["Gift card", "Value: $________",
      "For: ____________________", "Gift card code"]) {
      assert.equal(pieces.filter((p) => p.text === text).length, 9, text);
    }
    found(pieces, [ADD_IT, NO_EXPIRY], "the sheet's words");
  });
});
