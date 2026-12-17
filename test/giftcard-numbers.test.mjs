// Criteria tests for #1106, Number gift cards with four digits from
// 2027: the four boxes of its "Done when", one test each, named for
// its box. Written from the issue alone, before the fix (2026-12-17),
// by an agent other than the one that builds it.
//
// Held out of `npm test` by its name until the fix lands. The
// implementer turns all four on with
//
//   git mv test/giftcard-numbers.criteria.mjs \
//     test/giftcard-numbers.test.mjs
//
// Readings where the criteria leave a detail open:
// - A card is "numbered in 2027" when the count gives it a 2027
//   number: the year on the farm's clock (America/New_York), so 12:30
//   AM on January 1, 2027 there is 2027 and 11:30 PM on December 31,
//   2026 is 2026.
// - "Both forms" in the help and the error: each names a three-digit
//   form (YYYY-NNN, or an example such as 2026-001) and a four-digit
//   one (YYYY-NNNN, or 2027-0001). The wording is the implementer's.
// - The criteria do not say what becomes of a hand-entered 2027 number
//   with three digits (2027-001): refused, padded or kept. No test here
//   holds it either way.
// - The 10,000th card of a year is made by entering 2027-9999 by hand,
//   which moves the year's count to it, as `--number` does today, and
//   then selling the next card in the cart.
// - "A readable number" for that card is the year, a hyphen and the
//   count in full: 2027-10000. The number only grows longer. Nothing
//   is cut off, rounded or wrapped: the record, its receipt number, the
//   certificate's NO. line, the card's email, its receipt, the register
//   and `giftcards show` each carry it whole, and the certificate draws
//   it on one line inside its border.
//
// Three test helpers read a number as exactly three digits and would
// misread a 2027 number (2027-0001 as 2027-000). They now read three
// or more, which changes nothing for the 2026 cards their tests issue:
// test/giftcard-sales.mjs (numbersIn), test/giftcards-cart-4.test.mjs
// (NUMBERS and NUMBER) and test/giftcards-cart.test.mjs (ABOUT_A_CARD).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  NUMBER, findByCode, getCard, issueCard,
} from "../netlify/functions/lib/giftcard-records.mjs";
import {
  printCards, reportCards,
} from "../netlify/functions/lib/giftcards.mjs";
import {
  replaceableReference,
} from "../netlify/functions/lib/square-shapes.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  BUYER, body, cardLines, codeOf, emailed, flat, named, outbox, paid,
  pdfText, to,
} from "./giftcard-world.mjs";
import { quiet } from "./giftcard-sales.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// A moment on the farm's clock.
const ZONE = "America/New_York";
const at = (day, h = 9, m = 0) => instant(day, h, m, ZONE);

const ENV = {
  URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret",
  SITE_CONTEXT: "dev", SQUARE_ENV: "fake",
};
const ROBIN = { name: "Robin Example", email: "robin@example.com" };
const BEA = { name: "Bea Example", email: "bea@example.com" };
const KIT = "kit@example.com";
const LEE = "lee@example.com";

// The CLI's command, as bin/nff calls it. -> the lines it printed
const run = async (stores, args, {
  flags = {}, now, mail = outbox().mail,
} = {}) => {
  const { giftcardsCommand } = await import("../bin/giftcards.mjs");
  const said = [];
  const [action, ...rest] = args;

  await giftcardsCommand(action, rest, {
    stores, flags, out: (line) => said.push(line), confirm: async () => true,
    env: ENV, mail, now,
  });

  return said;
};

// `giftcards issue` for a $50 card from Bea to Robin, `flags` added.
// -> the lines it printed
const issueByCli = (stores, { now, mail, flags = {} }) => run(stores,
  ["issue"], {
    now, mail, flags: {
      amount: "50", to: ROBIN.email, "to-name": ROBIN.name,
      buyer: BEA.email, "buyer-name": BEA.name, ...flags,
    },
  });

// The number `giftcards issue` says it issued.
const ISSUED = /^Issued gift card (\S+) \(/;
const issuedIn = (said) => {
  const line = said.find((l) => ISSUED.test(l));

  assert.ok(line, `issue names the card it made: ${said.join(" | ")}`);

  return ISSUED.exec(line)[1];
};

// One $25 card bought in the cart at `when`, emailed to `email`.
// -> its number
const sellCard = async (stores, { when, email, mail }) => {
  const order = await paid(stores, body([emailed(25, { email })], 2500, {
    fulfilment: null,
  }), { mail, when });

  return cardLines(order)[0].card;
};

// The attachment called `filename` in any of `mails`, or the test
// stops.
const attached = (mails, filename) => {
  const found = mails.map((m) => named(m, filename)).find(Boolean);

  assert.ok(found, `an email carries ${filename}: ${mails
    .flatMap((m) => (m.attachments || []).map((a) => a.filename))
    .join(", ")}`);

  return found;
};

// The mail to `email` that carries `filename`.
const mailWith = (sent, email, filename) => to(sent, email)
  .find((m) => named(m, filename));

// --- Reading a PDF ------------------------------------------------------

// The PDF's bytes as Latin-1, with every filtered stream (its font
// files and pictures) left out, so only its drawing remains.
const drawingOf = (attachment) => Buffer.from(attachment.content, "base64")
  .toString("latin1")
  .replace(/\/Filter\s*\/\w+[^>]*>>\s*stream[\s\S]*?endstream/g, " ");

const unescaped = (s) => s.replace(/\\([0-7]{1,3}|[\s\S])/g, (all, c) =>
  (/^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8)) : c));

const NUM = String.raw`(-?[\d.]+)`;
const TEXT = /\(((?:\\[\s\S]|[^\\)])*)\)\s*Tj/;
const FONT = new RegExp(String.raw`\/(\w+) ${NUM} Tf`);
const SPOT = new RegExp(`${NUM} ${NUM} Td`);
const TRACK = new RegExp(`${NUM} Tc`);

// One text block's words, where they start, and their font's resource
// name, size and letter spacing, or null for a block with no words.
const pieceOf = (ops) => {
  const [text, font, spot] = [TEXT, FONT, SPOT].map((re) => re.exec(ops));
  const track = TRACK.exec(ops);

  return text && font && spot ? {
    text: unescaped(text[1]), face: font[1], size: Number(font[2]),
    x: Number(spot[1]), y: Number(spot[2]),
    track: track ? Number(track[1]) : 0,
  } : null;
};

// Every piece of text the PDF draws, in order.
const piecesOf = (attachment) => [...drawingOf(attachment)
  .matchAll(/\bBT ([\s\S]*?) ET\b/g)].map(([, ops]) => pieceOf(ops))
  .filter(Boolean);

// Each font resource's glyph widths, codes 32 up, from its /Widths.
const widthsOf = (attachment) => {
  const raw = drawingOf(attachment);
  const objects = new Map([...raw.matchAll(/(\d+) 0 obj([\s\S]*?)endobj/g)]
    .map(([, id, inside]) => [id, inside]));
  const fonts = (/\/Font\s*<<([\s\S]*?)>>/.exec(raw) || ["", ""])[1];

  return new Map([...fonts.matchAll(/\/(\w+)\s+(\d+) 0 R/g)]
    .map(([, name, id]) => [name, (/\/Widths\s*\[([^\]]*)\]/
      .exec(objects.get(id) || "") || ["", ""])[1].trim().split(/\s+/)
      .map(Number)]));
};

// How wide a piece is drawn, in points. A face with no /Widths is
// taken at a full em a character, the widest it could be.
const drawnWidth = (piece, widths) => {
  const glyphs = widths.get(piece.face) || [];
  const units = [...piece.text].reduce((sum, ch) =>
    sum + (glyphs[ch.charCodeAt(0) - 32] || 1000), 0);

  return units * piece.size / 1000
    + piece.track * Math.max(piece.text.length - 1, 0);
};

// The certificate's border: the highest stroked box wider than 200
// points and taller than 40. -> [x, y, w, h], y its foot
const borderOf = (attachment) => [...drawingOf(attachment).matchAll(
  new RegExp(`${NUM} ${NUM} ${NUM} ${NUM} re S\\b`, "g"))]
  .map((m) => m.slice(1, 5).map(Number))
  .filter(([, , w, h]) => w > 200 && h > 40)
  .sort((a, b) => (b[1] + b[3]) - (a[1] + a[3]))[0];

// The certificate's NO. line: the one piece that starts "NO.".
const noLine = (certificate) => {
  const pieces = piecesOf(certificate).filter((p) => /^NO\./.test(p.text));

  assert.equal(pieces.length, 1, `one NO. line: ${pieces
    .map((p) => p.text).join(" | ")}`);

  return pieces[0];
};

// --- Help text ----------------------------------------------------------

// Whether `text` names a number of three digits and one of four.
const THREE = /\bYYYY-NNN\b|\b\d{4}-\d{3}\b/;
const FOUR = /\bYYYY-NNNN\b|\b\d{4}-\d{4}\b/;
const namesBothForms = (text) => THREE.test(text) && FOUR.test(text);

// The entry for `giftcards issue` in bin/nff's usage: its first line
// and the lines indented under it, joined.
const nffIssueHelp = () => {
  const lines = readFileSync(join(ROOT, "bin/nff"), "utf8").split("\n");
  const start = lines.findIndex((l) => l.startsWith(
    "  bin/nff giftcards issue"));

  assert.ok(start >= 0, "bin/nff's usage has a giftcards issue entry");

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^ {2}\S/.test(l) || !l.trim());

  return [lines[start], ...rest.slice(0, end < 0 ? rest.length : end)]
    .join(" ").replace(/\s+/g, " ");
};

// --- The tests ----------------------------------------------------------

describe("gift card numbers from 2027 (#1106)", () => {
  beforeEach(() => fakeSquare.forgetFake());

  it("1. A card numbered in 2027 or later is padded to four digits: "
    + "2027-0001", async (t) => {
    quiet(t);

    const stores = testStores();
    const { mail } = outbox();
    const card = (now) => issueCard(stores, {
      amount: 5000, recipient: ROBIN, buyer: BEA, origin: "farm", now,
    });

    // The first card of 2027, half an hour into the year on the farm's
    // clock.
    const first = await card(at("2027-01-01", 0, 30));

    assert.equal(first.card.number, "2027-0001");

    const stored = await stores.orders.get("giftcard/2027-0001");

    assert.ok(stored, "the card is stored as giftcard/2027-0001");
    assert.equal(stored.number, "2027-0001");
    assert.equal(stored.receipt, "GC-2027-0001");

    // The next, by the farm's CLI.
    const said = await issueByCli(stores, { now: at("2027-01-05"), mail });

    assert.equal(issuedIn(said), "2027-0002", said.join(" | "));
    assert.equal((await getCard(stores, "2027-0002")).receipt,
      "GC-2027-0002");

    // Blank cards for a market.
    const { cards } = await printCards(stores, {
      count: 2, now: at("2027-02-01"), by: "farm",
    });

    assert.deepEqual(cards.map((c) => c.number), ["2027-0003", "2027-0004"]);

    // A card bought in the cart.
    assert.equal(await sellCard(stores, {
      when: at("2027-03-01"), email: KIT, mail,
    }), "2027-0005");

    // And in a later year.
    assert.equal((await card(at("2028-01-01", 0, 30))).card.number,
      "2028-0001");
  });

  it("2. A 2026 card keeps its three-digit number everywhere it is "
    + "stored, printed and looked up", async (t) => {
    quiet(t);

    const stores = testStores();
    const { sent, mail } = outbox();
    const folder = mkdtempSync(join(tmpdir(), "card-numbers-"));
    const sheet = join(folder, "sheet.pdf");

    t.after(() => rmSync(folder, { recursive: true, force: true }));

    // The last evening of 2026 on the farm's clock: a card bought in
    // the cart, one issued by the farm and a blank one for a market.
    const bought = await sellCard(stores, {
      when: at("2026-12-31", 22, 0), email: KIT, mail,
    });
    const issued = issuedIn(await issueByCli(stores, {
      now: at("2026-12-31", 23, 30), mail,
    }));

    await run(stores, ["print"], {
      now: at("2026-12-31", 23, 40), flags: { count: "1", out: sheet },
    });

    const [blank] = (await reportCards(stores)).cards
      .filter((c) => c.amount === 0).map((c) => c.number);

    // Then 2027's first cards, each way a card is numbered.
    await issueByCli(stores, { now: at("2027-01-01", 0, 30), mail });
    await sellCard(stores, { when: at("2027-01-01", 9), email: LEE, mail });
    await printCards(stores, { count: 1, now: at("2027-01-02"), by: "farm" });

    // And a 2026 card numbered after them, to be emailed now.
    const late = (await issueCard(stores, {
      amount: 2500, origin: "farm",
      recipient: { name: "Sam Example", email: "sam@example.com" },
      status: "pending", deliverOn: "2026-12-31",
      now: at("2026-12-31", 23, 59),
    })).card.number;
    const numbers = [bought, issued, blank, late];

    // Stored.
    assert.deepEqual(numbers, ["2026-001", "2026-002", "2026-003",
      "2026-004"], "2026's cards, numbered in turn");

    const keys = (await stores.orders.list("giftcard/"))
      .map(({ key }) => key).filter((k) => k.startsWith("giftcard/2026-"));

    assert.deepEqual(keys.sort(), numbers.map((n) => `giftcard/${n}`),
      "each 2026 card stored under its three-digit number, and no other");
    for (const n of numbers) {
      const card = await stores.orders.get(`giftcard/${n}`);

      assert.equal(card.number, n);
      assert.equal(card.receipt, `GC-${n}`);
    }

    // Printed: the certificate, the card's email, the receipt, the
    // buyer's confirmation, the market sheet and the register.
    const toKit = mailWith(sent, KIT, `gift-card-${bought}.pdf`);
    const toRobin = mailWith(sent, ROBIN.email, `gift-card-${issued}.pdf`);

    for (const [mailed, n] of [[toKit, bought], [toRobin, issued]]) {
      assert.ok(mailed, `${n}'s card is emailed with gift-card-${n}.pdf`);
      assert.equal(noLine(named(mailed, `gift-card-${n}.pdf`)).text,
        `NO. ${n}`, `${n}'s certificate`);
      assert.ok(flat(mailed.text).includes(`Card number: ${n}`),
        `${n}'s email: ${flat(mailed.text)}`);
    }

    const receipt = pdfText(attached(to(sent, BUYER),
      `receipt-GC-${bought}.pdf`));

    for (const words of [`GC-${bought}`, `No. ${bought}`,
      `Gift card No. ${bought}`]) {
      assert.ok(receipt.includes(words), `the receipt reads ${words}: ${
        receipt}`);
    }
    assert.ok(to(sent, BUYER).some((m) => flat(m.text)
      .includes(`Gift card No. ${bought}`)), "the buyer's confirmation");
    assert.ok(pdfText({ content: readFileSync(sheet).toString("base64") })
      .includes(`Card number: ${blank}`), "the market sheet");

    const register = await run(stores, ["report"], {
      now: at("2027-01-03"), flags: { year: "2026" },
    });
    const listed = await run(stores, ["list"], { now: at("2027-01-03") });

    for (const n of numbers) {
      assert.ok(register.some((l) => l.split(/\s+/)[0] === n),
        `the register: ${register.join(" | ")}`);
      assert.ok(listed.some((l) => l.split(/\s+/)[0] === n),
        `the list: ${listed.join(" | ")}`);
    }

    // Looked up, after 2027's cards exist: by the library, by each CLI
    // command that takes a number, and by the patterns that read one.
    const now = at("2027-01-03");
    const kitsCode = codeOf(toKit);

    assert.equal((await findByCode(stores, kitsCode)).number, bought);
    for (const n of numbers) {
      assert.equal((await getCard(stores, n)).number, n, `getCard(${n})`);
      assert.ok(NUMBER.test(n), `NUMBER reads ${n}`);
      assert.ok(replaceableReference(`GC-${n}`), `GC-${n} is the site's`);
    }

    const said = [
      ...await run(stores, ["show", issued], { now }),
      ...await run(stores, ["redeem", issued], {
        now, flags: { amount: "5" },
      }),
      ...await run(stores, ["resend", issued], { now, mail }),
      ...await run(stores, ["void", issued], { now }),
      ...await run(stores, ["claim", bought], {
        now, mail, flags: { to: "pat@example.com" },
      }),
      ...await run(stores, ["activate", blank], {
        now, flags: { amount: "20", paid: "cash" },
      }),
      ...await run(stores, ["send", late], { now, mail }),
    ];

    for (const n of numbers) {
      assert.ok(said.some((l) => l.includes(n)), `${n}: ${said.join(" | ")}`);
    }
    assert.equal((await getCard(stores, issued)).status, "void");
    assert.equal((await getCard(stores, blank)).status, "active");
    assert.ok(to(sent, "pat@example.com").some((m) => flat(m.text)
      .includes(`gift card No. ${bought}`)), "the note a card was added");
  });

  it("3. --number on bin/nff giftcards issue takes both forms, and its "
    + "help and its error say so", async (t) => {
    quiet(t);

    const stores = testStores();
    const entered = (number, day) => issueByCli(stores, {
      now: at(day), flags: { number, sold: day, "no-send": true },
    });

    // Both forms are taken.
    await entered("2026-007", "2026-12-14");
    await entered("2027-0007", "2027-01-05");
    assert.ok(await getCard(stores, "2026-007"), "2026-007 entered");
    assert.ok(await getCard(stores, "2027-0007"), "2027-0007 entered");

    // The help: the CLI's own usage and bin/nff's entry for the command.
    const { USAGE } = await import("../bin/giftcards.mjs");
    const flag = (/\[--number ([^\]]+)\]/.exec(USAGE) || [])[1] || "";

    assert.ok(namesBothForms(flag) || namesBothForms(USAGE),
      `the CLI's usage names both forms: ${USAGE}`);
    assert.ok(namesBothForms(nffIssueHelp()),
      `bin/nff's help names both forms: ${nffIssueHelp()}`);

    // The error for a number of neither form, with nothing written.
    const before = (await stores.orders.list("giftcard/")).length;

    await assert.rejects(entered("2026-07", "2026-12-15"), (error) => {
      assert.ok(namesBothForms(error.message),
        `the error names both forms: ${error.message}`);

      return true;
    });
    assert.equal((await stores.orders.list("giftcard/")).length, before,
      "no card written");
  });

  it("4. The certificate's NO. line holds the stored number for a 2026 "
    + "card and a 2027 card, and the 10,000th card of a year has a "
    + "readable number", async (t) => {
    quiet(t);

    const stores = testStores();
    const { sent, mail } = outbox();
    const sell = (day, n) => sellCard(stores, {
      when: at(day), email: `holder${n}@example.com`, mail,
    });
    const certificateOf = (number, n) => attached(
      to(sent, `holder${n}@example.com`), `gift-card-${number}.pdf`);
    const countOf = (number) => Number(number.split("-")[1]);

    // Two cards in each year, each certificate its own stored number,
    // and the second one counted on from the first.
    const sold = [
      [await sell("2026-12-14", 1), 1], [await sell("2026-12-15", 2), 2],
      [await sell("2027-01-05", 3), 3], [await sell("2027-01-06", 4), 4],
    ];

    for (const [number, n] of sold) {
      const stored = await getCard(stores, number);

      assert.equal(noLine(certificateOf(number, n)).text,
        `NO. ${stored.number}`, `${number}'s certificate`);
    }
    assert.deepEqual(sold.map(([number]) => number.slice(0, 4)),
      ["2026", "2026", "2027", "2027"]);
    assert.equal(countOf(sold[1][0]), countOf(sold[0][0]) + 1, "2026");
    assert.equal(countOf(sold[3][0]), countOf(sold[2][0]) + 1, "2027");

    // The 10,000th card of 2027: the 9,999th entered by hand, then one
    // bought in the cart.
    await issueByCli(stores, {
      now: at("2027-02-01"), mail,
      flags: { number: "2027-9999", sold: "2027-02-01", "no-send": true },
    });

    const tenThousandth = await sell("2027-02-02", 5);
    const certificate = certificateOf(tenThousandth, 5);
    const line = noLine(certificate);
    const [x, y, w, h] = borderOf(certificate);
    const right = line.x + drawnWidth(line, widthsOf(certificate));

    // Readable: the year, a hyphen and the count in full, everywhere.
    assert.equal(tenThousandth, "2027-10000");
    assert.equal((await getCard(stores, tenThousandth)).receipt,
      "GC-2027-10000");
    assert.equal(line.text, "NO. 2027-10000", "the NO. line, whole");
    assert.ok(line.x >= x && right <= x + w && line.y >= y
      && line.y <= y + h, `the NO. line (${line.x} to ${right}, at ${
      line.y}) inside the certificate's border (${[x, y, w, h]})`);
    assert.ok(flat(mailWith(sent, "holder5@example.com",
      "gift-card-2027-10000.pdf").text).includes("Card number: 2027-10000"),
    "the card's email");

    const receipt = piecesOf(attached(to(sent, BUYER),
      "receipt-GC-2027-10000.pdf")).map((p) => p.text);

    for (const words of ["No. 2027-10000", "Gift card No. 2027-10000"]) {
      assert.ok(receipt.includes(words), `the receipt draws "${words}" on ${
        ""}one line: ${receipt.join(" | ")}`);
    }

    const register = await run(stores, ["report"], {
      now: at("2027-02-03"), flags: { year: "2027" },
    });
    const shown = await run(stores, ["show", "2027-10000"], {
      now: at("2027-02-03"),
    });

    assert.ok(register.some((l) => l.split(/\s+/)[0] === "2027-10000"),
      `the register: ${register.join(" | ")}`);
    assert.equal(shown[0].split(/\s+/)[0], "2027-10000", shown.join(" | "));
  });
});
