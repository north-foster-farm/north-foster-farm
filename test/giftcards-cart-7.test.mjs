// Criteria tests for the second round of reviews on pull request #1077
// (Close the gift card follow-ups left after review): criteria R2-1,
// R2-2, R2-3, R2-7 and R2-8 of the coordinator's list, one test each,
// named for it. R2-4 to R2-6, a deleted account's card lines and the
// farm's send, are test/job-cardsend-5.test.mjs.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Readings where a criterion leaves a detail open,
// each for the coordinator to rule on:
// - R2-1: each field is typed at checkout or on the contact page, and
//   the order or message is taken: the emails it sends are the ones
//   checked, every one of them.
// - R2-2 and R2-7: checkout refuses a phone number's shape in a name or
//   a message, so where the typed words could not get past it they are
//   put on the stored card or order, and the site's own send or
//   template renders the email from there. The resend's greeting names
//   the recipient by their first word, as it always has: what a person
//   reads there is that word as typed.
// - R2-3: checkout keeps typed text in its NFKC form, so the email's
//   dot is that form's; the breaker itself is held to the dot as typed.
// - R2-8: the seam is `cardState(line, timeZone)` in
//   assets/scripts/account/lib/card-state.mjs, given the farm's zone as
//   the page gives it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { cardState } from "../assets/scripts/account/lib/card-state.mjs";
import { handle as contact } from "../netlify/functions/contact.mjs";
import { swapCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { farmOrderPlaced } from "../netlify/functions/lib/templates.mjs";
import {
  typed, unmarked,
} from "../netlify/functions/lib/typed-text.mjs";
import {
  FARM, body, emailed, env, now, outbox, paid, place, to,
} from "./giftcard-world.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, INBOX, farm, isCard, jobsAt, shop,
} from "./job-cardsend-kit.mjs";

const MARK = String.fromCharCode(0xe000);
const ZW = String.fromCharCode(0x200b);
const TZ = "America/New_York";

// --- What a mail shows -------------------------------------------------

const FORMAT = /\p{Cf}/gu;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", "#39": "'",
  "#x27": "'", nbsp: " ", "#160": " " };
const decoded = (s) => s.replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? m);

// The HTML with every tag gone, stripped until nothing changes.
const untagged = (html) => {
  let left = String(html || "");
  let was;

  do {
    was = left;
    left = left.replace(/<[^>]*>/g, "");
  } while (left !== was);

  return left;
};

// What a person reads: the text part, and the HTML's text, each with
// no invisible format character.
const visible = (m) => [String(m.text || "").replace(FORMAT, ""),
  decoded(untagged(m.html)).replace(FORMAT, "")];

// The places a mail app reads as one run: the text part, and each text
// node of the HTML.
const places = (m) => [String(m.text || ""),
  ...String(m.html || "").split(/<[^>]*>/).map(decoded)];

// Whether `words` stand unbroken in any one place of the mail.
const standsIn = (m, words) => places(m).some((s) => s.includes(words));

// A run of digits and the marks that join a phone number's parts.
const RUN = /\d(?:[\s\-.()/,]*\d)*/g;

// Whether any one place joins `digits` into one run.
const joinsIn = (m, digits) => places(m).some((s) => (s.match(RUN) || [])
  .some((r) => r.replace(/\D/g, "").includes(digits)));

// The first broken tag in `html`, or "": a "<" met inside another tag,
// which a tag split in two or a span inside a tag's angle brackets
// both make, or a tag never closed.
const brokenTag = (html) => {
  const s = String(html || "");
  let open = -1;

  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "<" && open >= 0) return s.slice(open, i + 24);
    if (s[i] === "<") open = i;
    else if (s[i] === ">") open = -1;
  }

  return open >= 0 ? s.slice(open, open + 48) : "";
};

// Each fault R2-1 names in mail `m`. -> [string], none when it holds
const markupFaults = (m) => {
  const broken = brokenTag(m.html);

  return [
    broken ? `a broken tag: ${JSON.stringify(broken)}` : "",
    String(m.html || "").includes(MARK) ? "the mark in the HTML" : "",
    String(m.text || "").includes(MARK) ? "the mark in the text" : "",
    String(m.subject || "").includes(MARK) ? "the mark in the subject" : "",
  ].filter(Boolean);
};

// --- How the emails are made -------------------------------------------

// Pat's order of one card to Robin, typed as `card` says and given by
// `giver`, paid. -> every mail it sent
const orderMails = async ({ card = {}, giver = {} } = {}) => {
  const { sent, mail } = outbox();
  const { status, data } = await place(testStores(), body([emailed(25,
    card)], 2500, { fulfilment: null, customer: giver }), { mail });

  assert.equal(status, 200, `set up: the order is taken: ${
    JSON.stringify(data)}`);
  assert.ok(sent.length > 0, "set up: the order sent its emails");

  return sent;
};

// A message from the contact page with `message` typed. -> its mails
const contactMails = async (message) => {
  const { sent, mail } = outbox();
  const res = await contact(new Request("https://x/api/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json",
      "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ name: "Pat Example", email: "pat@example.com",
      message }),
  }), { stores: testStores(), env, now, mail, ip: "" });

  assert.equal(res.status, 200, "set up: the message is taken");
  assert.ok(sent.length > 0, "set up: the farm was emailed");

  return sent;
};

// The mark directly after the typed text, where the template's next
// tag begins, and directly before it, where the last tag ends.
const PLACED = {
  "at the end": (words) => `${words}${MARK}`,
  "at the start": (words) => `${MARK}${words}`,
};

// The four fields, each with the mark placed by `put`. -> its mails
const FIELDS = {
  "a gift message": (put) => orderMails({
    card: { message: put("Happy holidays from the coop") },
  }),
  "a recipient's name": (put) => orderMails({
    card: { to: put("Robin Example") },
  }),
  "a sender's name": (put) => orderMails({
    giver: put === PLACED["at the end"]
      ? { firstName: "Pat", lastName: put("Example") }
      : { firstName: put("Pat"), lastName: "Example" },
  }),
  "a contact form message": (put) => contactMails(
    put("Do you have duck eggs this week?")),
};

// --- R2-1 --------------------------------------------------------------

test("R2-1. No character a customer can type changes the markup of " +
  "any email: U+E000 typed into a gift message, a recipient's name, a " +
  "sender's name or a contact form message leaves every tag of the " +
  "HTML whole, and never appears in the HTML, the text part or the " +
  "subject.", async (t) => {
  quiet(t);

  for (const [field, make] of Object.entries(FIELDS)) {
    for (const [where, put] of Object.entries(PLACED)) {
      await t.test(`${field}, the mark ${where}`, async () => {
        const faults = (await make(put)).flatMap((m) => markupFaults(m)
          .map((fault) => `${m.subject}: ${fault}`));

        assert.deepEqual(faults, [], faults.join("\n"));
      });
    }
  }
});

// --- R2-2 --------------------------------------------------------------

// Each typed text, and the part of it a mail app would make a link or
// a number of.
const TYPED = [["evil.de", "evil.de"], ["call 555 0123 now", "555 0123"]];

// Lee's card to Robin, already sent, with the recipient's name as
// typed, and its new code sent by the farm's `giftcards resend`.
// -> the email that resends it
const resentTo = async (name) => {
  const w = await shop({ on: null });

  await swapCard(w.stores, w.number, (stored) => ({
    ...stored, recipient: { ...stored.recipient, name },
  }));

  const from = w.box.sent.length;
  const { text, failed } = await farm(w, "resend", [w.number]);
  const [mail] = to(w.box.sent.slice(from), INBOX).filter(isCard);

  assert.equal(failed, false, `set up: the farm resends it: ${text}`);
  assert.ok(mail, "set up: the email that resends it went");

  return mail;
};

// The card's words as typed: in the message, and in the recipient's
// name after "Robin".
const typedOn = (giftCard, words) => ({
  ...giftCard, to: `Robin ${words}`, message: words,
});

// The farm's notice of a paid order of one card, rendered by the
// site's template from the stored order, its card's words as typed.
const noticeWith = async (words) => {
  const order = await paid(testStores(), body([emailed(25,
    { message: "Happy holidays" })], 2500, { fulfilment: null }));

  return farmOrderPlaced({
    ...order,
    lines: order.lines.map((l) => (l.giftCard
      ? { ...l, giftCard: typedOn(l.giftCard, words) } : l)),
  }, { links: mailLinks(env) });
};

// The farm's notice as the order sent it, for typed words checkout
// takes.
const noticeSent = async (words) => {
  const [notice] = to(await orderMails({ card: typedOn({}, words) }), FARM);

  assert.ok(notice, "set up: the farm was told of the order");

  return notice;
};

// `part` broken in mail `m`, its digits apart, and `reads` read as
// typed.
const assertBroken = (m, reads, part) => {
  const digits = part.replace(/\D/g, "");

  assert.ok(!standsIn(m, part), `"${part}" stands unbroken in ${
    m.subject}`);
  assert.ok(!digits || !joinsIn(m, digits),
    `the digits of "${part}" join up in ${m.subject}`);
  assert.ok(visible(m).every((s) => s.includes(reads)),
    `${m.subject}: a person reads "${reads}" as typed`);
};

test("R2-2. Every email that carries text a buyer typed breaks it the " +
  "same way: the greeting of the email that resends a card, and the " +
  "farm's notice of an order with a gift card in it (the message and " +
  "the recipient's name). \"evil.de\" and \"call 555 0123 now\" never " +
  "appear unbroken in the HTML or the text part, and read as typed.",
async (t) => {
  quiet(t);

  for (const [words, part] of TYPED) {
    await t.test(`the resend's greeting, "${words}"`, async () => {
      const mail = await resentTo(words);

      assertBroken(mail, `Hi ${words.split(/\s+/)[0]},`, part);
    });

    await t.test(`the farm's notice, "${words}"`, async () => {
      const notice = await noticeWith(words);

      assertBroken(notice, words, part);
      assertBroken(notice, `Robin ${words}`, part);
    });
  }

  await t.test("the farm's notice as the order sent it, \"evil.de\"",
    async () => {
      const notice = await noticeSent("evil.de");

      assertBroken(notice, "evil.de", "evil.de");
      assertBroken(notice, "Robin evil.de", "evil.de");
    });
});

// --- R2-3 --------------------------------------------------------------

const DOTS = { "U+3002": "。", "U+FF0E": "．", "U+FF61": "｡" };
const ANY_DOT = /evil[.。．｡]de/;

// The breaker's work on `s`, as an email's render applies it.
const broken = (s) => unmarked({ text: typed(s), html: typed(s) });

test("R2-3. The breaker treats every character a browser or mail app " +
  "accepts as a dot in a domain as it treats \".\": U+3002, U+FF0E and " +
  "U+FF61. \"evil。de\" is broken as \"evil.de\" is.", async (t) => {
  quiet(t);

  const plain = broken("evil.de");

  assert.notDeepEqual(plain, { text: "evil.de", html: "evil.de" },
    "set up: \"evil.de\" is broken");

  for (const [name, dot] of Object.entries(DOTS)) {
    await t.test(name, async () => {
      const got = broken(`evil${dot}de`);
      const asTyped = { text: plain.text.replace(".", dot),
        html: plain.html.replace(".", dot) };

      assert.ok([JSON.stringify(asTyped), JSON.stringify(plain)]
        .includes(JSON.stringify(got)), `the breaker: ${
        JSON.stringify(got)}, not ${JSON.stringify(asTyped)}`);

      const [card] = to(await orderMails({
        card: { message: `See evil${dot}de soon` },
      }), INBOX).filter(isCard);

      assert.ok(card, "set up: the card's email went");
      assert.ok(!places(card).some((s) => ANY_DOT.test(s)),
        `"evil${dot}de" stands unbroken in the card's email`);
    });
  }
});

// --- R2-7 --------------------------------------------------------------

const SEPARATED = ["555-0123", "555.0123", "(555) 0123", "555 0123"];

// Lee's card to Robin on a later day, its message as typed on the
// stored card, sent by the jobs on its day. -> the card's email
const cardSentWith = async (message) => {
  const w = await shop();

  await swapCard(w.stores, w.number, (stored) => ({ ...stored, message }));
  await jobsAt(w, AT_EIGHT);

  const [card] = to(w.box.sent, INBOX).filter(isCard);

  assert.ok(card, "set up: the card's email went on its day");

  return card;
};

test("R2-7. Any separator between two digits is broken, not only a " +
  "space: \"555-0123\", \"555.0123\", \"(555) 0123\" and \"555 0123\" in " +
  "a typed message each come out with the digits apart in HTML and " +
  "text, and read as typed.", async (t) => {
  quiet(t);

  for (const spelling of SEPARATED) {
    await t.test(spelling, async () => {
      const message = `Ring ${spelling} after six`;
      const card = await cardSentWith(message);

      assert.ok(!standsIn(card, spelling), `"${spelling}" stands as typed`);
      assert.ok(!joinsIn(card, "5550123"), "the digits join up");
      assert.ok(card.text.includes(ZW) || /<span>/.test(card.html),
        "set up: the email breaks typed text");
      assert.ok(visible(card).every((s) => s.includes(message)),
        `a person reads "${message}" as typed`);
    });
  }
});

// --- R2-8 --------------------------------------------------------------

// A card line of the account's data, its email sent at `sentAt`.
const sentLine = (sentAt) => ({
  card: "2026-006", label: "Gift card No. 2026-006",
  giftCard: { amount: 5000, by: "email", to: "Robin Example",
    email: INBOX, on: "2026-12-15", sentAt },
});

test("R2-8. On the account page, a card's sent day is the day in the " +
  "farm's time zone (America/New_York), not UTC: sent at 23:30 Eastern " +
  "on 2026-12-15 it shows December 15, and at 00:30 Eastern on " +
  "2026-12-16 it shows December 16.", () => {
  // 23:30 and 00:30 Eastern Standard Time, UTC-5, read days later: on
  // the day itself a card reads "sent today" (2026-12-16, N).
  const later = new Date("2026-12-20T15:00:00.000Z");
  const late = cardState(sentLine("2026-12-16T04:30:00.000Z"), TZ, later);
  const early = cardState(sentLine("2026-12-16T05:30:00.000Z"), TZ, later);

  assert.ok(late.includes("December 15"), `23:30: ${late}`);
  assert.ok(!late.includes("December 16"), `23:30: ${late}`);
  assert.ok(early.includes("December 16"), `00:30: ${early}`);
  assert.ok(!early.includes("December 15"), `00:30: ${early}`);
});
