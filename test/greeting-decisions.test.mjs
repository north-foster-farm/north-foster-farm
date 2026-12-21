// Criteria tests for two decisions James made on #1110 (Greet by the
// name as given), 2026-12-21, written before either is built:
//
// - B, approved final: in the "order confirmed" email, where a record
//   has no name, the line reads "Thanks." in place of "Thanks, .". With
//   a name it is unchanged.
// - C2: the store credit email greets a one-name record by name ("Hi
//   Pat,"), like every other email. It replaces C1, which greeted only
//   a stored first name and read "Hi," for a one-field record. A
//   one-field record is greeted by its first word, as the shared
//   greeting does for customer records, a stored first name is greeted
//   whole, and a record with no name at all still reads "Hi,".
//
// Each email is rendered through the same seams as test/greeting.test.mjs
// and read in its text part and its HTML.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import { grantCredit } from "../netlify/functions/lib/credit.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { orderConfirmed } from "../netlify/functions/lib/templates.mjs";
import { order as orderFor } from "./farm-notice-place-fixtures.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { outbox } from "./giftcard-world.mjs";

const NOW = new Date("2026-12-12T15:00:00Z");
const PAT = "pat@example.com";
const ENV = { URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret" };
const LINKS = {
  site: "https://x", orders: "https://x/account/", contact: null,
  order: "https://x/order/",
};
const ORDER_URL = "https://x/account/orders/NFF-2610-ABCD/";

// Records with no name to greet by: none at all, and a last name alone,
// which is never greeted by (#496).
const NO_NAME = [
  ["no name at all", { firstName: "", lastName: "", name: "" }],
  ["a last name alone", { firstName: "", lastName: "Example",
    name: "Example" }],
];

// --- Reading an email ----------------------------------------------

const decode = (s) => s.replaceAll("&nbsp;", " ").replaceAll("&#39;", "'")
  .replaceAll("&quot;", "\"").replaceAll("&amp;", "&");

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

const htmlText = (m) => decode(stripTags(String(m.html || "")
  .replace(/<(?:head|style)\b[\s\S]*?<\/(?:head|style)>/gi, " ")
  .replace(/<(?:br|\/(?:p|li|tr|td|div|h\d|table))\b[^>]*>/gi, "\n")));

// The text part and the HTML, each as its lines, trimmed only.
const parts = (m) => [["text", String(m.text || "")], ["html", htmlText(m)]]
  .map(([part, s]) => [part, s.split("\n").map((l) => l.trim())
    .filter(Boolean)]);

// Whether a line is `opening` whole, or starts with it and goes on.
const opensWith = (lines, opening) => lines.some((l) => l === opening
  || l.startsWith(`${opening} `));

// That `m` opens `opening` in its text and its HTML.
const assertOpens = (m, opening, what) => {
  assert.ok(m, `${what}: the email was sent`);
  for (const [part, lines] of parts(m)) {
    assert.ok(opensWith(lines, opening),
      `${what} (${part}) reads "${opening}":\n${
        JSON.stringify(lines.slice(0, 12), null, 1)}`);
  }
};

// That no line of `m`, text or HTML, holds `phrase`.
const assertLacks = (m, phrase, what) => {
  for (const [part, lines] of parts(m)) {
    assert.deepEqual(lines.filter((l) => l.includes(phrase)), [],
      `${what} (${part}) never reads "${phrase}"`);
  }
};

// --- The emails ----------------------------------------------------

// The order confirmed email, its customer stored as `who`.
const confirmed = (who) => orderConfirmed({
  ...orderFor("onfarm"), customer: { email: PAT, ...who },
}, { orderUrl: ORDER_URL, links: LINKS });

// The store credit email to an account stored as `who`, as
// lib/credit-notice.mjs sends it after a grant.
const creditEmail = async (who) => {
  const stores = testStores();

  await saveCustomer(stores, { email: PAT, ...who });
  await grantCredit(stores, PAT, {
    amount: 500, now: NOW, from: { kind: "farm" },
  });

  const { sent, mail } = outbox();

  await tellGrants(stores, PAT, { now: NOW, mail, env: ENV });
  assert.equal(sent.length, 1, `one email: ${sent.map((m) => m.subject)}`);

  return sent[0];
};

// --- The tests -----------------------------------------------------

describe("B: the order confirmed email with no name", () => {
  it("reads \"Thanks.\" where the record has no name, never \"Thanks, .\"",
    (t) => {
      quiet(t);

      for (const [label, who] of NO_NAME) {
        const m = confirmed(who);

        assertOpens(m, "Thanks.", `order confirmed, ${label}`);
        assertLacks(m, "Thanks, .", `order confirmed, ${label}`);
      }
    });

  it("reads \"Thanks, NAME.\" unchanged where the record has a name",
    (t) => {
      quiet(t);

      assertOpens(confirmed({ firstName: "Pat", lastName: "Example",
        name: "Pat Example" }), "Thanks, Pat.", "order confirmed, Pat");
      assertOpens(confirmed({ name: "Pat Example" }), "Thanks, Pat.",
        "order confirmed, \"Pat Example\" in one field");
    });
});

describe("C2: the store credit email greets like every other email", () => {
  it("greets a one-field record by its first word, \"Hi Pat,\"",
    async (t) => {
      quiet(t);

      for (const name of ["Pat Example", "Pat"]) {
        assertOpens(await creditEmail({ name }), "Hi Pat,",
          `store credit, "${name}" in one field`);
      }
    });

  it("greets a stored first name whole", async (t) => {
    quiet(t);

    assertOpens(await creditEmail({ firstName: "Mary Ann",
      lastName: "Example", name: "Mary Ann Example" }), "Hi Mary Ann,",
    "store credit, first name \"Mary Ann\"");
  });

  it("reads \"Hi,\" for a record with no name at all", async (t) => {
    quiet(t);

    assertOpens(await creditEmail({ firstName: "", lastName: "", name: "" }),
      "Hi,", "store credit, no name at all");
  });
});
