// Criteria tests for "Shorten the credit email's last paragraph"
// (James, 2026-12-17: "the final paragraph should read simply, 'At
// checkout, select "Use credit".'"), held out of `npm test` until the
// wording lands.
//
// Turn it on, in the commit that changes the wording:
//   git mv test/credit-email-close.criteria.mjs \
//     test/credit-email-close.test.mjs
//
// Written before the implementation, by a different agent. Each `it`
// is named for its box on the issue. The call shapes may be adapted;
// the expected values may not.
//
// The third box asks a question of James, which no test can answer.
// Its test holds the gift card emails to one of his two answers: the
// sentence they carry today, or the credit email's new one, the same
// in every gift card email that says it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { giftCardEntries } from "../netlify/functions/lib/giftcard-library.mjs";
import { library } from "../netlify/functions/lib/library.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import { creditGranted } from "../netlify/functions/lib/templates.mjs";

const NEW = "At checkout, select \"Use credit\".";
const OLD = "Credit pays for products and delivery fees, not a gift card. " +
  "At checkout, check \"Use credit\".";
const GIFT_TODAY = "Check \"Use credit\" at checkout. It pays for products " +
  "and delivery fees.";

const LINKS = mailLinks({ SITE_URL: "https://x" });

// Every kind of grant the email opens with, with and without the
// order button.
const GRANTS = [
  [{ amount: 1_200, from: { group: "vff", round: "2026-11-01",
    kind: "host" } }, { name: "Pat", groupName: "The Village" }],
  [{ amount: 1_200, from: { kind: "farm", reason: "late" } }, {}],
  [{ amount: 1_200, from: { kind: "farm", reason: "text",
    text: "Sorry for the wait." } }, { name: "Pat" }],
];

const unescape = (s) => s.replace(/&quot;/g, "\"").replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// The plain text's last paragraph above the links row: the line
// before the blank line that opens "Your orders: ..." or
// "Contact us: ...".
const lastTextParagraph = (text) => {
  const lines = text.split("\n");
  const rowAt = lines.findIndex((l, i) => l === "" &&
    /^(Your orders|Contact us): /.test(lines[i + 1] || ""));

  assert.ok(rowAt > 0, `a links row in:\n${text}`);

  return lines[rowAt - 1];
};

// Tags are stripped until none is left, so no "<" survives one pass.
const stripTags = (s) => {
  let out = s;
  let before;
  do {
    before = out;
    out = out.replace(/<[^>]+>/g, "");
  } while (out !== before);
  return out;
};

// The HTML's last paragraph in the card: the last <p> with no style of
// its own (the links row and the footer carry one).
const lastHtmlParagraph = (html) => {
  const found = [...html.matchAll(/<p>(.*?)<\/p>/gs)];

  assert.ok(found.length > 0, "a paragraph in the HTML");

  return unescape(stripTags(found.at(-1)[1]));
};

const assertCloses = (mail, what) => {
  assert.equal(lastTextParagraph(mail.text), NEW, `${what}, text`);
  assert.equal(lastHtmlParagraph(mail.html), NEW, `${what}, HTML`);
};

const creditEntries = () => library.filter((e) =>
  e.id.startsWith("credit-granted"));

describe("the credit email's last paragraph (2026-12-17)", () => {
  it("1. The email's final paragraph reads: At checkout, select " +
    "\"Use credit\".", () => {
    for (const [entry, opts] of GRANTS) {
      for (const links of [LINKS, { ...LINKS, order: null }]) {
        const mail = creditGranted(entry, { ...opts, links });
        const what = `${entry.from.kind}, order button ${!!links.order}`;

        assertCloses(mail, what);
        assert.ok(!mail.text.includes("not a gift card"),
          `${what}: the old first sentence is gone`);
        assert.ok(!mail.text.includes("check \"Use credit\""),
          `${what}: "check" is now "select"`);
      }
    }
  });

  it("2. The email library and its tests hold the new wording", () => {
    const entries = creditEntries();

    assert.ok(entries.length >= 2,
      `the library's credit emails: ${entries.map((e) => e.id)}`);
    for (const e of entries) {
      const mail = e.build(LINKS);

      assertCloses(mail, e.id);
      assert.ok(!mail.text.includes(OLD), `${e.id}: no old wording`);
    }
  });

  it("3. The same sentence in the gift card emails is put to James: " +
    "change it to match, or leave it", () => {
    const said = giftCardEntries
      .map((e) => [e.id, e.build(LINKS).text.replace(/\s+/g, " ")])
      .filter(([, text]) => text.includes("\"Use credit\""));

    assert.ok(said.length >= 2,
      `the gift card emails that name "Use credit": ${said.map(([id]) => id)}`);

    const answers = said.map(([id, text]) => {
      const kept = text.includes(GIFT_TODAY);
      const matched = text.includes(NEW);

      assert.ok(kept !== matched,
        `${id}: one of James's two answers, word for word:\n${text}`);

      return kept ? "leave it" : "change it to match";
    });

    assert.equal(new Set(answers).size, 1,
      `every gift card email gives the same answer: ${answers}`);
  });
});
