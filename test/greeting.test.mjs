// Criteria tests for #1105, greet a gift card's recipient without
// splitting the name, one test for each box of its "Done when". Written
// from the issue alone, before the fix (2026-12-17), by an agent that
// does not implement it. James chose option (a): a name given in one
// field is greeted as typed ("Hi Mary Ann Example,"), and the gift card
// dialog keeps its single "Recipient name" field. A record that stores
// a first or last name is greeted by its stored first name alone, and
// an empty first name gives "Hi," and never the last name (#496).
//
// Revised 2026-12-21 for James's decision A2, on #1110: the name as
// typed, whole, is for a gift card's recipient only. A customer or
// order record that holds one `name` field, from before the first and
// last names were split, keeps the greeting it had on `next` before
// #1105: its first word ("Hi Mary,"). The store credit email, which
// on `next` reads only a stored first name, keeps "Hi," for such a
// record. A stored first name is greeted whole ("Hi Mary Ann,").
//
// The one interface fact these tests rely on is the shared piece,
// `greetingName(who)` in netlify/functions/lib/greeting.mjs: it takes a
// customer record or a single name string (a gift card recipient's)
// and returns the name an email greets by, or "" when there is none.
// It is imported inside the
// tests that need it, so the others report on their own while it does
// not exist.
//
// The check of box 4 has two halves.
//
// First, `greetingName` gives each record and each recipient's name the
// name A2 says, and every email that greets by name, rendered from a
// record or a name, greets by it. That
// counts the customer emails of lib/templates.mjs that greet (order
// confirmed, changed and canceled, a missed and a moved delivery, the
// quiet notice, an address decision, the Farm News welcome and a
// store credit grant, sent by lib/credit-notice.mjs) and the five gift
// card emails of lib/giftcard-mail.mjs, each through the function that
// sends it where it has one. A record with a last name alone, for which
// the shared piece gives no name, is checked never to be greeted by its
// last name (#496). How an email reads with no name is left to the
// review's tests at the end of this file.
//
// Second, no source file under netlify/ cuts a name itself. A cut is
// any of: a split on spaces whose first piece is taken (by `[0]`,
// `.at(0)`, `.shift()`, `.slice(0, 1)` or a destructuring of its
// first element), a match of the first run of non-spaces, a replace
// that drops everything from the first space on, a slice up to the
// first space, or a function of its own named firstName, firstWord or
// givenName. It leaves out:
// - lib/greeting.mjs, the shared piece: under A2 it takes the first
//   word of a record's one `name`. One cut is allowed there.
// - lib/auth.mjs, nameParts: a record from before the name split
//   prefills the order form's first and last name fields from its one
//   `name`. That fills a form for the customer to correct, and greets
//   nobody. One cut is allowed there, as today.
// - lib/square.mjs, createCustomer: Square's profile takes a given and
//   a family name. Square reads them, and no email does. One cut is
//   allowed there, as today.
// - Splits on spaces whose first piece is never taken (word wrapping in
//   lib/pdf.mjs, the town's last word in lib/describe.mjs).
// - Code outside netlify/: no email is made there.
// It counts lib/edit.mjs, which stores the first word of a record's one
// `name` as the order's first name, which the email for the changed
// order then greets by.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { giftcardsCommand } from "../bin/giftcards.mjs";
import { readGiftLine } from "../assets/scripts/order/lib/gift-lines.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import {
  grantCredit, grantGiftCard,
} from "../netlify/functions/lib/credit.mjs";
import {
  sendCard, tellAdded,
} from "../netlify/functions/lib/giftcard-emails.mjs";
import { giftCard } from "../netlify/functions/lib/giftcard-mail.mjs";
import {
  dropDeletion, reissueBalance,
} from "../netlify/functions/lib/giftcard-reissue.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import {
  getCustomer, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  addressDecision, missedDelivery, movedDelivery, newsWelcome,
  orderCancelled, orderChanged, orderConfirmed, quietNotice,
} from "../netlify/functions/lib/templates.mjs";
import { order as orderFor } from "./farm-notice-place-fixtures.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  body, emailed, outbox, paid, to,
} from "./giftcard-world.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GREETING = "../netlify/functions/lib/greeting.mjs";

const NOW = new Date("2026-12-12T15:00:00Z");
const MARY = "mary.ann@example.com";
const ENV = { URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret" };
const LINKS = {
  site: "https://x", orders: "https://x/account/", contact: null,
  order: "https://x/order/",
};
const CODE = "SAMP-RXYZ-CARD-2345";

// Made-up people: a first name with a space in it, stored apart from
// the last, the same person's record from before the name split, with
// one `name` field, and a record with a last name alone.
const STORED = {
  firstName: "Mary Ann", lastName: "Example", name: "Mary Ann Example",
};
const ONE_FIELD = { name: "Mary Ann Example" };
const LAST_ONLY = { firstName: "", lastName: "Example", name: "Example" };

// Each record, and the name A2 greets it by: the stored first name
// whole, the first word of a one-field record as on `next`, or none.
const RECORDS = [
  ["first name \"Mary Ann\"", STORED, "Mary Ann"],
  ["\"Mary Ann Example\" in one field, from before the split", ONE_FIELD,
    "Mary"],
  ["a last name alone", LAST_ONLY, ""],
];

// Names typed into one field, each with a space in it.
const TYPED = ["Mary Ann Example", "Mary Ann"];

// --- Reading an email ----------------------------------------------

const decode = (s) => s.replaceAll("&nbsp;", " ").replaceAll("&#39;", "'")
  .replaceAll("&quot;", "\"").replaceAll("&amp;", "&");

// The lines a person reads, in the text part and in the HTML.
const textLines = (m) => String(m.text || "").split("\n")
  .map((l) => l.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim())
  .filter(Boolean);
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
const htmlLines = (m) => htmlText(m).split("\n")
  .map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);

// Whether a line is `opening` whole, or starts with it and goes on.
const opensWith = (lines, opening) => lines.some((l) => l === opening
  || l.startsWith(`${opening} `));

// That `m` opens `opening` in its text and its HTML.
const assertOpens = (m, opening, what) => {
  assert.ok(m, `${what}: the email was sent`);
  for (const [part, lines] of [["text", textLines(m)],
    ["html", htmlLines(m)]]) {
    assert.ok(opensWith(lines, opening),
      `${what} (${part}) reads "${opening}":\n${lines.join("\n")}`);
  }
};

// That `m` opens `opening` in its text and its HTML, each line only
// trimmed, so a line break, tab or run of spaces in it shows.
const assertOpensExactly = (m, opening, what) => {
  assert.ok(m, `${what}: the email was sent`);
  for (const [part, s] of [["text", String(m.text || "")],
    ["html", htmlText(m)]]) {
    const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);

    assert.ok(opensWith(lines, opening),
      `${what} (${part}) reads "${opening}" exactly:\n${
        JSON.stringify(lines.slice(0, 12), null, 1)}`);
  }
};

// That `m` opens with none of `openings`, in text or HTML.
const assertNever = (m, openings, what) => {
  assert.ok(m, `${what}: the email was sent`);

  const lines = [...textLines(m), ...htmlLines(m)];
  const found = openings.filter((o) => opensWith(lines, o));

  assert.deepEqual(found, [], `${what} cuts the name:\n${lines.join("\n")}`);
};

// Each way to cut `name` at a space: "Mary Ann Example" -> "Mary",
// "Mary Ann".
const cutsOf = (name) => {
  const words = name.split(" ");

  return words.slice(1).map((_, i) => words.slice(0, i + 1).join(" "));
};

// --- The gift card emails, through what sends them -----------------

// A sent mailbox, and `run` given its mail. -> the one email sent
const onlyMail = async (run) => {
  const { sent, mail } = outbox();

  await run(mail);
  assert.equal(sent.length, 1, `one email: ${sent.map((m) => m.subject)}`);

  return sent[0];
};

// A card to `name` at Mary's address, issued by the farm.
const cardTo = (stores, name) => issueCard(stores, {
  amount: 2500, recipient: { name, email: MARY }, origin: "farm", now: NOW,
});

// The account, stored as `who` says.
const account = async (stores, who) => {
  await saveCustomer(stores, { email: MARY, ...who });

  return getCustomer(stores, MARY);
};

// A gift card email, by its name in the deck, made for a card's
// recipient named `name` or for an account stored as `who`. Each
// returns { mail, who }: the email, and what its greeting comes from.
const GIFT_EMAILS = {
  // A1, the card's own email.
  async card(name) {
    const stores = testStores();
    const { card, code } = await cardTo(stores, name);
    const mail = await onlyMail((m) => sendCard(stores, card, code, {
      env: ENV, mail: m, now: NOW,
    }));

    return { mail, who: name };
  },
  // A3, a lost card's new code, as the farm's `giftcards resend` sends
  // it.
  async newCode(name) {
    const stores = testStores();
    const { card } = await cardTo(stores, name);
    const mail = await onlyMail((m) => giftcardsCommand("resend",
      [card.number], { stores, out: () => {}, env: ENV, mail: m, now: NOW }));

    return { mail, who: name };
  },
  // A2, to the account a card was added to.
  async added(who) {
    const stores = testStores();
    const stored = await account(stores, who);
    const mail = await onlyMail((m) => tellAdded(stores, MARY,
      { number: "2026-901", amount: 2500 }, { env: ENV, mail: m, now: NOW }));

    return { mail, who: stored };
  },
  // A4, a deleted account's balance on a new card.
  async balance(who) {
    const stores = testStores();
    const stored = await account(stores, who);

    await grantGiftCard(stores, MARY, {
      amount: 2000, card: "2026-902", now: NOW,
    });

    const mail = await onlyMail((m) => reissueBalance(stores, MARY, {
      env: ENV, mail: m, now: NOW,
    }));

    return { mail, who: stored };
  },
  // A4's dropped form: the deletion dropped, the account kept.
  async kept(who) {
    const stores = testStores();
    const stored = await account(stores, who);

    await grantGiftCard(stores, MARY, {
      amount: 2000, card: "2026-902", now: NOW,
    });
    await reissueBalance(stores, MARY, {
      env: ENV, now: NOW, mail: async () => {
        throw new Error("Resend answered 500.");
      },
    }).catch(() => null);

    const mail = await onlyMail((m) => dropDeletion(stores, MARY, {
      env: ENV, mail: m, now: NOW,
    }));

    return { mail, who: stored };
  },
};

// The emails greeting a card's recipient, by the card's one name field,
// and those greeting an account.
const BY_CARD = ["card", "newCode"];
const BY_ACCOUNT = ["added", "balance", "kept"];

// How each opens on a name: "Hi NAME," or A2's "NAME, we added".
const hi = (name) => `Hi ${name},`;
const GIFT_OPENING = {
  card: hi, newCode: hi, balance: hi, kept: hi,
  added: (name) => `${name}, we added`,
};

// --- Box 4: every email that greets by name ------------------------

const ORDER_URL = "https://x/account/orders/NFF-2610-ABCD/";
const PICK_URL = `${ORDER_URL}pick/`;
const ON = new Date("2026-10-08T22:00:00Z");

// The order fixture with its customer stored as `who`.
const orderOf = (way, who) => ({
  ...orderFor(way), customer: { email: MARY, ...who },
});

// Each customer email that greets by name: how it opens on a name, and
// how it is made from a record. -> { mail, who }
const GREETERS = {
  orderConfirmed: {
    opens: (n) => `Thanks, ${n}.`,
    make: (who) => {
      const o = orderOf("onfarm", who);

      return { mail: orderConfirmed(o, { orderUrl: ORDER_URL,
        links: LINKS }), who: o.customer };
    },
  },
  orderChanged: {
    opens: (n) => `${n}, your order has been updated.`,
    make: (who) => {
      const o = orderOf("onfarm", who);

      return { mail: orderChanged(o, { orderUrl: ORDER_URL, links: LINKS }),
        who: o.customer };
    },
  },
  orderCancelled: {
    opens: hi,
    make: (who) => {
      const o = orderOf("onfarm", who);

      return { mail: orderCancelled(o, { by: "customer", refunded: 6200,
        links: LINKS }), who: o.customer };
    },
  },
  missedDelivery: {
    opens: hi,
    make: (who) => {
      const o = { ...orderOf("delivery", who), refunds: [] };

      return { mail: missedDelivery(o, { pickUrl: PICK_URL, links: LINKS,
        now: ON }), who: o.customer };
    },
  },
  movedDelivery: {
    opens: hi,
    make: (who) => {
      const o = { ...orderOf("delivery", who), refunds: [],
        attempted: { date: "2026-10-01" } };

      return { mail: movedDelivery(o, { pickUrl: PICK_URL, links: LINKS,
        now: ON }), who: o.customer };
    },
  },
  quietNotice: {
    opens: hi,
    make: (who) => {
      const customer = { email: MARY, ...who };

      return { mail: quietNotice(customer, { links: LINKS }), who: customer };
    },
  },
  addressDecision: {
    opens: hi,
    make: (who) => {
      const customer = { email: MARY, ...who, address: {
        address1: "1 Main St", town: "Foster", zip: "02825",
      } };

      return { mail: addressDecision(customer, "approved", { links: LINKS }),
        who: customer };
    },
  },
  newsWelcome: {
    opens: hi,
    make: (who) => {
      const customer = { email: MARY, ...who };

      return { mail: newsWelcome(customer, "https://x/news/?unsubscribe=t",
        { links: LINKS }), who: customer };
    },
  },
  creditGranted: {
    opens: hi,
    // On `next` it reads only a stored first name (lib/credit-notice.mjs),
    // so a record from before the split reads "Hi,". A2 keeps that.
    oneField: "Hi,",
    async make(who) {
      const stores = testStores();
      const stored = await account(stores, who);

      await grantCredit(stores, MARY, {
        amount: 500, now: NOW, from: { kind: "farm" },
      });

      const mail = await onlyMail((m) => tellGrants(stores, MARY, {
        now: NOW, mail: m, env: ENV,
      }));

      return { mail, who: stored };
    },
  },
  ...Object.fromEntries(BY_ACCOUNT.map((name) => [`gift card: ${name}`, {
    opens: GIFT_OPENING[name], make: GIFT_EMAILS[name],
  }])),
};

// That an email made by `greeter` for `who` greets by `name`, the name
// the shared piece gives for it.
const assertGreetsBy = async ([email, greeter], [label, who, name]) => {
  const made = await greeter.make(who);
  const what = `${email}, ${label}`;

  if (who === ONE_FIELD && greeter.oneField) {
    assertOpens(made.mail, greeter.oneField, what);
  } else if (name) {
    assertOpens(made.mail, greeter.opens(name), what);
  } else if (made.who && made.who.lastName) {
    // No name to greet by: never the last name in its place (#496).
    assertNever(made.mail, [greeter.opens(made.who.lastName)], what);
  }
};

// --- Box 4: no second way of deriving it ---------------------------

// A split on spaces: " ", / /, /\s/ or /\s+/, as the source writes it.
const SPACES = String.raw`(?:\/(?:\\s| )[+*]?\/[a-z]*|"[ ]+"|'[ ]+')`;
const SPLIT = String.raw`\.split\(\s*${SPACES}\s*\)`;
const FIRST = String.raw`(?:\[\s*0\s*\]|\.at\(\s*0\s*\)|\.shift\(\s*\)` +
  String.raw`|\.slice\(\s*0\s*,\s*1\s*\))`;

const CUTS = [
  ["a split on spaces, its first piece taken",
    new RegExp(`${SPLIT}\\s*${FIRST}`, "g")],
  ["a split on spaces, its first piece destructured",
    new RegExp(String.raw`\b(?:const|let|var)\s*\[\s*[\w$]+[^\]]*\]\s*=` +
      String.raw`[^;]{0,200}?${SPLIT}`, "g")],
  ["the first run of non-spaces matched",
    /\.match\(\s*\/\^?\(?(?:\\S|\[\^\\s\]|\[\^ \])[+*]/g],
  ["everything from the first space replaced away",
    /\.replace\(\s*\/(?:\\s| )[+*]?\.[*+]/g],
  ["a slice up to the first space",
    new RegExp(String.raw`\.(?:slice|substring|substr)\(\s*0\s*,` +
      String.raw`[^;]{0,120}?\.(?:indexOf|search)\(\s*(?:" "|' '|\/\\s|\/ )`,
    "g")],
  ["a function of its own named for a first name",
    new RegExp(String.raw`\b(?:const|let|var)\s+(?:firstName|firstWord|` +
      String.raw`givenName)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>` +
      String.raw`|\bfunction\s+(?:firstName|firstWord|givenName)\s*\(`, "g")],
];

// Whole-line comments and block comments blanked, their newlines kept,
// so a comment that quotes a cut is not one.
const code = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
  .replace(/^[ \t]*\/\/.*$/gm, "");

// Every cut in `source`. -> ["line N: what"]
const cutsIn = (source) => {
  const text = code(source);
  const lineOf = (index) => text.slice(0, index).split("\n").length;

  return CUTS.flatMap(([what, re]) => [...text.matchAll(re)]
    .map((m) => `line ${lineOf(m.index)}: ${what}`));
};

// The cuts each left-out file may keep, at most.
const LEFT_OUT = {
  "netlify/functions/lib/greeting.mjs": 1,
  "netlify/functions/lib/auth.mjs": 1,
  "netlify/functions/lib/square.mjs": 1,
};

const SOURCES = readdirSync(resolve(ROOT, "netlify"), { recursive: true })
  .filter((f) => /\.m?js$/.test(f) && !f.split(/[\\/]/).includes(
    "node_modules"))
  .map((f) => relative(ROOT, resolve(ROOT, "netlify", f)));

// The detector's own samples: each cut it must find, and the code it
// must leave alone (from lib/describe.mjs, lib/pdf.mjs and others).
const CUT_SAMPLES = [
  "const first = name.split(\" \")[0];",
  "const first = String(name).trim().split(/\\s+/)[0] || \"\";",
  "const first = name.split(/\\s/).at(0);",
  "const first = name.split(/ +/).shift();",
  "const [first] = name.trim().split(/\\s+/);",
  "const [given, ...rest] = String(customer.name || \"\").split(/\\s+/);",
  "firstName: order.customer.firstName\n  || order.customer.name" +
    ".split(/\\s+/)[0],",
  "const first = (name.match(/^\\S+/) || [\"\"])[0];",
  "const first = name.replace(/\\s.*$/, \"\");",
  "const first = name.slice(0, name.indexOf(\" \"));",
  "const firstWord = (s) => s;",
  "function givenName(s) { return s; }",
];
const CLEAN_SAMPLES = [
  "const ends = (window) => window.split(/\\s*–\\s*/);",
  "for (const word of printable(text).split(\" \").filter(Boolean)) {}",
  "return said(town.split(/\\s+/).at(-1));",
  "return signatures.split(\" \").some((entry) => entry);",
  "const name = greetingName(customer);",
  "const firstName = clean(body.firstName);",
  "const firstName = given(first, customer.firstName);",
  "// The old way: name.split(/\\s+/)[0], which cut Mary Ann.",
  "/* const first = name.split(\" \")[0]; */",
];

// --- The tests -----------------------------------------------------

describe("#1105: greet by the name as given, from one shared piece", () => {
  it("1. No gift card email takes a first name by cutting a single name " +
    "field at a space", async (t) => {
    quiet(t);

    // A card's one name field, its recipient's.
    for (const name of TYPED) {
      const cuts = cutsOf(name);

      for (const email of BY_CARD) {
        const { mail } = await GIFT_EMAILS[email](name);

        assertNever(mail, cuts.map(GIFT_OPENING[email]),
          `${email}, to "${name}"`);
      }
    }

    // An account with a stored first name: never a cut of it, or of its
    // `name`. (A record from before the split, with only `name`, keeps
    // its first word under A2: tests 3 and 4.)
    for (const email of BY_ACCOUNT) {
      const { mail } = await GIFT_EMAILS[email](STORED);

      assertNever(mail, cutsOf(STORED.firstName).map(GIFT_OPENING[email]),
        `${email}, an account with first name "${STORED.firstName}"`);
    }
  });

  it("2. James chose (a): a name given in one field is greeted as typed, " +
    "and the gift card dialog keeps its single \"Recipient name\" field",
  async (t) => {
    quiet(t);

    // The dialog: one field for the recipient's name, none for a first
    // or last name.
    const dialog = readFileSync(resolve(ROOT,
      "layouts/partials/order/gift-dialog.html"), "utf8");
    const labels = [...dialog.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)]
      .map((m) => m[1].replace(/\s+/g, " ").trim());

    assert.equal(labels.filter((l) => /^Recipient name\b/.test(l)).length,
      1, `one "Recipient name" field: ${labels.join(" / ")}`);
    assert.deepEqual(labels.filter((l) =>
      /\b(?:first|last|given|family) name\b|\bsurname\b/i.test(l)), [],
    "no first or last name field");

    // The dialog's rules keep the name whole.
    const { line } = readGiftLine({ giftCard: {
      amount: 25, by: "email", to: "Mary Ann Example", email: MARY,
    } }, {
      now: instant("2026-10-06", 9, 0, "America/New_York"),
      timeZone: "America/New_York", caps: { min: 1, max: 500 },
    });

    assert.equal(line && line.giftCard.to, "Mary Ann Example",
      "the line keeps the name as typed");

    // A card bought in the cart for "Mary Ann Example": its email greets
    // her as typed.
    const stores = testStores();
    const { sent, mail } = outbox();

    await paid(stores, body([emailed(25, {
      to: "Mary Ann Example", email: MARY,
    })], 2_500, { fulfilment: null }), { mail });

    const [gift] = to(sent, MARY);

    assertOpens(gift, "Hi Mary Ann Example,", "the card's own email");
  });

  it("3. Every call of firstName on a plain string in the gift card " +
    "emails is checked, and a test holds a first name with a space in it",
  async (t) => {
    quiet(t);

    // The card's one name field, as typed, in A1 and A3.
    for (const email of BY_CARD) {
      for (const name of TYPED) {
        const { mail } = await GIFT_EMAILS[email](name);

        assertOpens(mail, GIFT_OPENING[email](name), `${email}, to "${name}"`);
      }
    }

    // An account in A2, A4 and A4's dropped form: its stored first name,
    // "Mary Ann", whole. A record from before the split, with only
    // `name`, keeps the first word it had on `next` (A2).
    for (const email of BY_ACCOUNT) {
      const stored = await GIFT_EMAILS[email](STORED);
      const old = await GIFT_EMAILS[email](ONE_FIELD);

      assertOpens(stored.mail, GIFT_OPENING[email]("Mary Ann"),
        `${email}, first name "Mary Ann", last name "Example"`);
      assertOpens(old.mail, GIFT_OPENING[email]("Mary"),
        `${email}, "Mary Ann Example" in one field, from before the split`);
    }

    // The template A1 is made with, given the card alone.
    const m = giftCard({
      number: "2026-012", amount: 2500, status: "active", spent: [],
      claimed: null, voided: null, anonymous: true, buyer: null,
      recipient: { name: "Mary Ann", email: MARY }, message: "",
    }, CODE, { links: LINKS });

    assertOpens(m, "Hi Mary Ann,", "giftCard, to \"Mary Ann\"");
  });

  it("4. Every email that greets by name takes the name from the one " +
    "shared piece, and a check fails on a second way of deriving it",
  async (t) => {
    quiet(t);

    // The check finds each cut it is meant to, and nothing else.
    for (const sample of CUT_SAMPLES) {
      assert.ok(cutsIn(sample).length > 0, `finds the cut in: ${sample}`);
    }
    for (const sample of CLEAN_SAMPLES) {
      assert.deepEqual(cutsIn(sample), [], `no cut in: ${sample}`);
    }

    // And over the site's server code, none is left.
    const found = SOURCES.flatMap((file) => {
      const cuts = cutsIn(readFileSync(resolve(ROOT, file), "utf8"));

      return cuts.length > (LEFT_OUT[file] || 0)
        ? cuts.map((c) => `${file} ${c}`) : [];
    });

    assert.ok(SOURCES.includes("netlify/functions/lib/templates.mjs"),
      "the check reads the templates");
    assert.deepEqual(found, [], `a second way to a greeting name:\n${
      found.join("\n")}`);

    // The shared piece gives each record, and each recipient's name, the
    // name A2 says.
    const { greetingName } = await import(GREETING);

    for (const [label, who, name] of RECORDS) {
      assert.equal(greetingName(who), name, `greetingName, ${label}`);
    }
    for (const name of TYPED) {
      assert.equal(greetingName(name), name, `greetingName("${name}")`);
    }

    // Every email that greets by name greets by that name, from a record
    // or from a card's one name field.
    for (const greeter of Object.entries(GREETERS)) {
      for (const record of RECORDS) {
        await assertGreetsBy(greeter, record);
      }
    }
    for (const email of BY_CARD) {
      for (const name of TYPED) {
        await assertGreetsBy([`gift card: ${email}`, {
          opens: GIFT_OPENING[email], make: GIFT_EMAILS[email],
        }], [`to "${name}"`, name, name]);
      }
    }
  });
});

// --- The review's findings (2026-12-21) ----------------------------

// A recipient's name as it may be typed: spaces around it, a line break,
// a tab, a run of spaces.
const SPACED = ["Pat  \n Example", "Pat\tExample", "Pat   Example",
  "  Pat Example  "];

// A stored first name with spaces around it, and records with no name to
// greet by.
const PADDED = {
  firstName: "  Mary Ann  ", lastName: "Example", name: "Mary Ann Example",
};
const NO_NAME = [["a last name alone", LAST_ONLY],
  ["no name at all", { firstName: "", lastName: "", name: "" }]];

// How an email opens with no name to greet by, in the form `next`'s
// emails already use: "Hi," for "Hi NAME,", and for "NAME, we added"
// the gift card email's "We added" (lib/giftcard-mail.mjs), the
// sentence without the name. orderConfirmed's "Thanks, NAME." has no
// such form yet and is left out (a question for James).
const OPENS_BARE = {
  orderChanged: "Your order has been updated.",
  "gift card: added": "We added",
};
const bareOpening = ([email, greeter]) => OPENS_BARE[email]
  || (greeter.opens === hi ? "Hi," : null);

describe("#1105 review: the name an email greets by, tidied", () => {
  it("a recipient's name with a line break, a tab or a run of spaces is " +
    "greeted with single spaces, trimmed, and never cut", async (t) => {
    quiet(t);

    for (const email of BY_CARD) {
      for (const name of SPACED) {
        const { mail } = await GIFT_EMAILS[email](name);

        assertOpensExactly(mail, "Hi Pat Example,",
          `${email}, to ${JSON.stringify(name)}`);
      }
    }
  });

  it("a stored first name with spaces around it is greeted trimmed",
    async (t) => {
      quiet(t);

      for (const [email, greeter] of Object.entries(GREETERS)) {
        const { mail } = await greeter.make(PADDED);

        assertOpensExactly(mail, greeter.opens("Mary Ann"),
          `${email}, first name ${JSON.stringify(PADDED.firstName)}`);
      }
    });

  it("with no name to greet by, no email leaves a gap where the name " +
    "goes", async (t) => {
    quiet(t);

    for (const greeter of Object.entries(GREETERS)) {
      const opening = bareOpening(greeter);

      for (const [label, who] of opening ? NO_NAME : []) {
        const { mail } = await greeter[1].make(who);

        assertOpensExactly(mail, opening, `${greeter[0]}, ${label}`);
      }
    }
  });
});
