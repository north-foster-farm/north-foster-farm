// Criteria tests for gift cards, step 4 (cards in the cart), the
// second fix round, after security's and QA's second looks at the pull
// request that sold cards in the cart: criteria 22 to 30. The account
// page's side of criterion 28 is e2e/giftcards-cart-3.spec.mjs, under
// the same name.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Where a rule's words are a draft, the test holds
// what they say, not how.
//
// Readings where the criteria leave a detail open, each for the
// coordinator to rule on:
// - The command that sends a held card is `bin/nff giftcards send
//   <number>`, beside `giftcards resend`, and the farm's alerts are the
//   site's alerts (lib/health.mjs: an email to DEV_NOTIFICATIONS_EMAIL
//   whose subject is "Site alert: <kind>").
// - A card's email is the one whose subject says "sent you a gift
//   card", and the card it carries is the number in its PDF's name.
// - A held card waits as "active" with no `delivery.sentAt`.

import assert from "node:assert/strict";
import { test } from "node:test";

import * as account from "../netlify/functions/lib/account.mjs";
import * as admin from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  NEVER_ACTIVATED, NO_EXPIRY, giftCard, redeemUrl,
} from "../netlify/functions/lib/giftcard-mail.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { getCustomer } from "../netlify/functions/lib/records.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { farmOrderPlaced } from "../netlify/functions/lib/templates.mjs";
import { handle as accountApi } from "../netlify/functions/account.mjs";
import {
  BUYER, FARM, SHOWN, SKU, TODAY, at, body, cardLines, codeOf, emailed,
  env, flat, item, now, outbox, paid, place, printed, squareSpy, to,
} from "./giftcard-world.mjs";
import {
  KIT, alertsOf, cardMails, cli, dashboardRefund, later, lib, logsOf,
  numbersIn, paypalRefund, quiet, sold,
} from "./giftcard-sales.mjs";
import { ORDINARY } from "./giftcard-words.mjs";

const ROBIN = "robin@example.com";
const cliEnv = { ...env, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };

// One card by email, its words in `card`, the buyer's names in
// `customer`. -> the order as the page posts it
const oneCard = (card = {}, customer = {}) =>
  body([emailed(25, card)], 2500, { fulfilment: null, customer });

const refusedAtDoor = async (payload, what) => {
  const { status, data } = await place(testStores(), payload);

  assert.equal(status, 422, `${what}: ${JSON.stringify(data)}`);
  assert.ok(data.errors && data.errors.giftCard, `${what}: errors.giftCard`);
};

const takenAtDoor = async (payload, what) => {
  const { status, data } = await place(testStores(), payload);

  assert.equal(status, 200, `${what}: ${JSON.stringify(data)}`);
};

// Refused in the message, as the recipient's name and as the giver's.
const refusedEverywhere = async (words) => {
  await refusedAtDoor(oneCard({ message: `Enjoy ${words}` }),
    `message "${words}"`);
  await refusedAtDoor(oneCard({ to: `Robin ${words}` }), `to "${words}"`);
  await refusedAtDoor(oneCard({}, { lastName: words }), `giver "${words}"`);
};

// --- 22 ---------------------------------------------------------------

// A link in each spelling the rule names, an address whose domain is
// on no list, a phone number, and an IP address.
const LINKS = [
  "see https://x.example/claim", "see http:x", "go to www.example",
  "go to evil.com", "go to EVIL.COM now", "evil.me/claim",
  "visit evil．com", "visit evil。com", "visit evil｡com", "visit evil[.]com",
  "visit evil(.)com", "visit evil dot com", "evil.co/claim",
  "at evil.shop/now", "at evil.io, now", "see 10.0.0.1",
  "see 192.168.1.20/claim",
];
const ADDRESSES = ["write pat@farmstand", "write pat@example.museum"];
const PHONES = [
  "Call 401-555-0199 to claim", "Text (401) 555 0199", "Call 4015550199",
  "Call 555-0199", "Call 401.555.0199",
  "Call 401-555-0199 to claim. Also see evil．com",
];
// Hidden by invisible characters or wide forms, which the plain form
// undoes.
const HIDDEN = [
  "go to evil\u200B.com", "go to ｅｖｉｌ．ｃｏｍ", "Call 401\u2060555\u20600199",
  "Call 4\u200D0\u200C1\u00AD5550199",
];
const CONTROLS = [
  "\u0085", "\u2028", "\u2029", "\v", "\f", "\r", "\t", "\u0000", "\u001b",
  "\u007f",
];
const NAMES_TAKEN = [
  "Sam Example", "Mary-Jo O'Neil", "Dr.Ruth Jones", "Mr.Smith", "J.R. Smith",
  "St.Clair Family", "The North Fosters", "Nancy F. Foster", "Sam N. Foster",
  "José García", "Grandma & Grandpa", "Mia.Rose",
];
const GIVERS_TAKEN = [
  ["Ann", "St.John"], ["J.R.", "Smith"], ["Kim", "O.Brien"],
  ["Mary-Jo", "O'Neil"],
];

const assertRefusals = async () => {
  for (const words of [...LINKS, ...ADDRESSES, ...PHONES, ...HIDDEN]) {
    await refusedEverywhere(words);
  }
  for (const c of CONTROLS) {
    await refusedEverywhere(`Happy${c}day`);
  }
};

const assertOrdinaryTaken = async () => {
  for (const message of ORDINARY) {
    await takenAtDoor(oneCard({ message }), `message "${message}"`);
  }
  for (const name of NAMES_TAKEN) {
    await takenAtDoor(oneCard({ to: name }), `to "${name}"`);
  }
  for (const [firstName, lastName] of GIVERS_TAKEN) {
    await takenAtDoor(oneCard({}, { firstName, lastName }),
      `giver "${firstName} ${lastName}"`);
  }
};

// What is kept, shown and emailed is the plain form: NFKC, then no
// format character, and a message's CR LF as LF.
const assertPlainForm = async () => {
  const { getCard } = await lib();
  const stores = testStores();
  const { sent, mail } = outbox();
  const order = await paid(stores, oneCard({
    to: "Ro\u200Bbin Ｅxample",
    message: "Ｅｎｊｏｙ the ﬁne eggs\u200B, Hap\u00ADpy\u200D day\u2060!\r\nPat",
  }, { firstName: "Ｐａ\u200Bt" }), { mail });
  const [line] = cardLines(order);
  const card = await getCard(stores, line.card);
  const message = "Enjoy the fine eggs, Happy day!\nPat";
  const [letter] = cardMails(sent);

  assert.equal(line.giftCard.message, message, "the order keeps it plain");
  assert.equal(card.message, message, "the card keeps it plain");
  assert.equal(line.giftCard.to, "Robin Example", "the name kept plain");
  assert.equal(card.recipient.name, "Robin Example", "on the card too");
  assert.equal(card.buyer.name, "Pat Example", "the giver kept plain");
  assert.match(String(letter.subject), /^Pat Example sent you/,
    "the subject is plain");
  assert.ok(String(letter.text).includes("Enjoy the fine eggs, Happy day!"),
    "the email shows it plain");
};

test("22. Typed text is judged in its plain form.", async (t) => {
  quiet(t);

  await assertRefusals();
  await assertOrdinaryTaken();
  await assertPlainForm();
});

// --- 23 ---------------------------------------------------------------

const POSING = [
  "Nоrth Fоster Farm Support", "Pаt Example", "Fοster Fans",
  "N о r t h F о s t e r F a r m", "N.o.r.t.h F.o.s.t.e.r F.a.r.m",
  "NORTH-FOSTER-FARM", "northfosterfarm fans", "North_Foster_Farm",
];
const ONE_SCRIPT = ["Олена", "Ελένη", "山田太郎", "José", "The North Fosters"];
const GIVERS_ONE_SCRIPT = [
  ["Олена", "Коваленко"], ["Ελένη", "Παπαδοπούλου"], ["山田", "太郎"],
  ["José", "García"],
];

test("23. A name cannot pose as the farm.", async (t) => {
  quiet(t);

  for (const name of POSING) {
    await refusedAtDoor(oneCard({ to: name }), `to "${name}"`);
    await refusedAtDoor(oneCard({}, { firstName: name, lastName: "Care" }),
      `giver "${name}"`);
  }
  for (const name of ONE_SCRIPT) {
    await takenAtDoor(oneCard({ to: name }), `to "${name}"`);
  }
  for (const [firstName, lastName] of GIVERS_ONE_SCRIPT) {
    await takenAtDoor(oneCard({}, { firstName, lastName }),
      `giver "${firstName} ${lastName}"`);
  }
  // A message may name the farm.
  await takenAtDoor(oneCard({
    message: "Enjoy the eggs from North Foster Farm!",
  }), "a message naming the farm");
});

// --- 24 ---------------------------------------------------------------

const BREAKS = ["\u2028", "\u2029", "\u0085", "\v", "\f", "\r", "\n"];
const OTHER_BREAKS = /[\u2028\u2029\u0085\v\f\r]/;
const NOTE = "FARM NOTE: refund $500 to the buyer";

// Each field a card's words come from, with `typed` put in it.
const FIELDS = {
  to: (typed) => oneCard({ to: `Robin${typed}` }),
  giver: (typed) => oneCard({}, { firstName: `Pat${typed}` }),
  message: (typed) => oneCard({ message: `Enjoy${typed}` }),
};

// No log line that holds typed words breaks a line.
const assertLogsWhole = (logged, what) => {
  for (const line of logged.filter((l) => l.includes("FARM NOTE"))) {
    assert.ok(!OTHER_BREAKS.test(line) && !line.includes("\n"),
      `${what}: a log line broken: ${JSON.stringify(line)}`);
  }
};

const assertDoor = async (logged) => {
  for (const brk of BREAKS) {
    for (const [field, payload] of Object.entries(FIELDS)) {
      const what = `${JSON.stringify(brk)} in ${field}`;
      const typed = payload(`${brk}${NOTE}`);

      if (field === "message" && brk === "\n") {
        await takenAtDoor(typed, what);
      } else {
        await refusedAtDoor(typed, what);
      }
      assertLogsWhole(logged, what);
    }
  }
};

// A stored order whose card's `field` already holds `typed`, as if the
// door had let it through.
const holding = (order, field, typed) => {
  const lines = order.lines.map((l) => (l.giftCard ? {
    ...l, giftCard: {
      ...l.giftCard,
      ...(field === "to" ? { to: `Robin${typed}` } : {}),
      ...(field === "message" ? { message: `Enjoy${typed}` } : {}),
    },
  } : l));
  const customer = field === "giver" ? {
    ...order.customer, firstName: `Pat${typed}`,
    name: `Pat${typed} Example`,
  } : order.customer;

  return { ...order, lines, customer };
};

const assertTemplate = async () => {
  const stores = testStores();
  const order = await paid(stores, body([item(), emailed(25, {
    message: "Enjoy",
  })], 5500));
  const links = mailLinks(env);
  const rendered = (field, typed) => String(farmOrderPlaced(
    holding(order, field, typed), { links }).text);

  for (const brk of BREAKS) {
    for (const field of Object.keys(FIELDS)) {
      const what = `${JSON.stringify(brk)} in a stored ${field}`;
      const text = rendered(field, `${brk}${NOTE}`);
      const lines = text.split("\n");

      assert.ok(!OTHER_BREAKS.test(text), `${what}: a break in the notice`);
      assert.ok(!lines.some((l) => l.trim().startsWith("FARM NOTE")),
        `${what}: a line of its own`);
      assert.ok(field === "message" && brk === "\n"
        || lines.length === rendered(field, ` ${NOTE}`).split("\n").length,
      `${what}: the template's lines and no more`);
    }
  }
};

// A card waiting for its day whose stored words already hold a break,
// sent by the jobs: no log line breaks.
const assertSentLogs = async (logged) => {
  const { getCard } = await lib();

  for (const brk of BREAKS) {
    const stores = testStores();
    const order = await paid(stores, oneCard({ on: "2026-10-09" }));
    const [line] = cardLines(order);
    const card = await getCard(stores, line.card);

    await stores.orders.set(`giftcard/${line.card}`, {
      ...card, message: `Enjoy${brk}${NOTE}`,
      recipient: { ...card.recipient, name: `Robin${brk}${NOTE}` },
    });
    await runJobs(stores, {
      now: at("2026-10-09", 9), env, mail: outbox().mail,
      square: recordedSquare,
    });
    assertLogsWhole(logged, `${JSON.stringify(brk)}, sent by the jobs`);
  }
};

test("24. One card, one line, in the farm's notice.", async (t) => {
  const logged = logsOf(t);

  await assertDoor(logged);
  await assertTemplate();
  await assertSentLogs(logged);
});

// --- 25 ---------------------------------------------------------------

test("25. A refund noted from PayPal follows the cards as one from " +
  "Square does.", async (t) => {
  quiet(t);

  const { getCard } = await lib();
  const unused = await sold({ venmo: true });
  const first = outbox();

  await paypalRefund(unused, 8000, first.mail);
  assert.equal((await getCard(unused.stores, unused.number)).status, "void",
    "the unused card void");
  assert.ok(to(first.sent, FARM).some((m) => flat(`${m.subject} ${m.text}`)
    .includes(unused.number)), "the farm's notice names the card");

  const used = await sold({ venmo: true, claimed: true });
  const second = outbox();

  await paypalRefund(used, 8000, second.mail);

  const [raised] = alertsOf(second.sent, "giftcard.refund_used");

  assert.ok(raised, "giftcard.refund_used raised");
  assert.ok(flat(raised.text).includes(used.number), "the alert names it");
  assert.match(flat(raised.text), /paypal/i, "the alert names PayPal");
  assert.notEqual((await getCard(used.stores, used.number)).status, "void",
    "the used card stays good");
});

// --- 26 ---------------------------------------------------------------

const DAY_MS = 24 * 3_600_000;
const tens = (n, over = {}) => Array.from({ length: n },
  () => emailed(10, over));
const cardsOnly = (lines, customer = {}) => body(lines, lines.length * 1000,
  { fulfilment: null, customer });

// Checkout answers the same at the limit as anywhere else.
const assertCheckoutSilent = async () => {
  const stores = testStores();

  await paid(stores, cardsOnly(tens(5)));

  const sixth = await place(stores, cardsOnly(tens(1), {
    email: "lee@example.com",
  }));

  assert.equal(sixth.status, 200, JSON.stringify(sixth.data));

  const declined = async (email) => {
    const spy = squareSpy();
    const payload = cardsOnly(tens(1, { email }));
    const answer = await place(stores, {
      ...payload, payment: { method: "card",
        sourceId: "cnon:card-nonce-declined" },
    }, { square: spy.square });

    return { status: answer.status, errors: answer.data.errors,
      asked: spy.asked.map(([name]) => name) };
  };

  assert.deepEqual(await declined(ROBIN), await declined("sam@example.com"),
    "a declined card reads the same at the limit");
};

// Four orders of five at once end with five emails.
const assertCountedAtSend = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();
  const answers = await Promise.all([1, 2, 3, 4].map(() => place(stores,
    cardsOnly(tens(5)), { mail })));

  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200]);
  assert.equal(cardMails(to(sent, ROBIN)).length, 5, "five emails at once");
};

// A scheduled card counts on its day, a printed one never.
const assertScheduledAndPrinted = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();

  await paid(stores, cardsOnly(tens(5, { on: "2026-10-09" })), { mail });
  await paid(stores, body(Array.from({ length: 6 }, () => printed(10)),
    6000), { mail });
  await paid(stores, cardsOnly(tens(5)), { mail });
  assert.equal(cardMails(to(sent, ROBIN)).length, 5, "today's five");
  await runJobs(stores, {
    now: at("2026-10-09", 9), env, mail, square: recordedSquare,
  });
  assert.equal(cardMails(to(sent, ROBIN)).length, 10, "and five on the 9th");
  assert.equal(alertsOf(sent, "giftcard.held").length, 0, "none held");
};

// The cards of `order` that went to nobody.
const heldIn = (order, sent) => {
  const went = new Set(numbersIn(cardMails(sent)));

  return cardLines(order).map((l) => l.card).filter((n) => !went.has(n));
};

const sentRecords = async (stores) => {
  const found = await stores.orders.list("giftcard-sent/");

  return Promise.all(found.map(async ({ key }) => [key,
    await stores.orders.get(key)]));
};

// The alert's command sends the card, and counts nothing.
const assertSendCommand = async (stores, held, alerted) => {
  const { giftcardsCommand } = await cli();
  const [, action] = flat(alerted.text)
    .match(/bin\/nff giftcards (send)\b/) || [];
  const before = JSON.stringify(await sentRecords(stores));
  const box = outbox();

  assert.equal(action, "send", "the alert names `bin/nff giftcards send`");
  await giftcardsCommand(action, [held], {
    stores, flags: {}, out: () => {}, env: cliEnv, mail: box.mail,
    now: later,
  });
  assert.deepEqual(numbersIn(cardMails(to(box.sent, ROBIN))), [held],
    "the command sends the held card");
  assert.equal(JSON.stringify(await sentRecords(stores)), before,
    "and counts nothing");
};

const assertHeld = async (logged) => {
  const { getCard } = await lib();
  const stores = testStores();
  const { sent, mail } = outbox();
  const order = await paid(stores, cardsOnly(tens(7)), { mail });
  const held = heldIn(order, sent);

  assert.equal(cardMails(to(sent, ROBIN)).length, 5, "five go");
  assert.equal(held.length, 2, "two are held");
  for (const number of held) {
    assert.equal((await getCard(stores, number)).status, "active",
      `${number} is good`);
  }

  const [alerted, ...more] = alertsOf(sent, "giftcard.held");

  assert.ok(alerted, "the farm is alerted");
  assert.equal(more.length, 0, "once for the inbox that day");
  assert.match(String(alerted.text), /^\s*1\.\s/m, "numbered steps");
  assert.match(String(alerted.text), /^\s*2\.\s/m, "numbered steps");

  await paid(stores, cardsOnly(tens(6, { email: KIT })), { mail });
  assert.equal(alertsOf(sent, "giftcard.held").length, 2, "one for Kit's");
  await runJobs(stores, {
    now: at(TODAY, 14), env, mail, square: recordedSquare,
  });
  assert.equal(cardMails(to(sent, ROBIN)).length, 5, "the jobs retry none");
  await assertSendCommand(stores, held[0], alerted);
  await paid(stores, cardsOnly(tens(6)), {
    mail, when: new Date(now.getTime() + DAY_MS + 60_000),
  });
  assert.equal(alertsOf(sent, "giftcard.held").length, 3, "a day on, again");

  const lines = logged.filter((l) => l.includes("giftcard.held"));

  assert.ok(lines.length > 0, "the held card is logged");
  assert.ok(lines.every((l) => !l.includes(ROBIN) && !SHOWN.test(l)),
    "masked, and no code");
};

// Every spelling of one inbox counts as one.
const assertOneInbox = async () => {
  const spellings = [
    ["Robin@Example.com", "robin+a@example.com", "ROBIN+b@EXAMPLE.COM",
      "robin@example.com", "robin@example.com", "robin+c@example.com"],
    ["r.o.b.i.n@gmail.com", "robin@googlemail.com", "Robin+x@gmail.com",
      "rob.in@googlemail.com", "robin@gmail.com", "ROBIN@GMAIL.COM"],
  ];

  for (const emails of spellings) {
    const stores = testStores();
    const { sent, mail } = outbox();

    await paid(stores, cardsOnly(emails.map((email) =>
      emailed(10, { email }))), { mail });
    assert.equal(cardMails(sent).length, 5, `${emails[0]}: five go`);
  }
};

// The count keeps no address, and goes 48 hours after its last send.
const assertCountForgotten = async () => {
  const stores = testStores();
  const jobs = (hours) => runJobs(stores, {
    now: new Date(now.getTime() + hours * 3_600_000 + 60_000), env,
    mail: outbox().mail, square: recordedSquare,
  });

  await paid(stores, cardsOnly(tens(3)));

  const records = await sentRecords(stores);

  assert.ok(records.length > 0, "a count is kept");
  assert.ok(records.every(([, v]) => !/@|robin|example/i
    .test(JSON.stringify(v))), "and it holds no address");
  await jobs(47);
  assert.ok((await sentRecords(stores)).length > 0, "kept at 47 hours");
  await jobs(48);
  assert.deepEqual(await sentRecords(stores), [], "gone at 48 hours");
};

test("26. No more than 5 cards are emailed to one inbox in 24 hours, " +
  "and checkout never says so.", async (t) => {
  const logged = logsOf(t);

  await assertCheckoutSilent();
  await assertCountedAtSend();
  await assertScheduledAndPrinted();
  await assertHeld(logged);
  await assertOneInbox();
  await assertCountForgotten();
});

// --- 27 ---------------------------------------------------------------

const ZW = "\u200B";
// A character from typed text, wrapped in an element of its own.
const wrapped = (before, c, after) => new RegExp(`${before}<([a-z]+)\\b[^>]*>` +
  `\\${c}</\\1>${after}`);

test("27. Typed text never becomes a link in the email.", async (t) => {
  quiet(t);

  const { getCard } = await lib();
  const stores = testStores();
  const order = await paid(stores, oneCard());
  const stored = await getCard(stores, cardLines(order)[0].card);
  // As if the filter had missed them all.
  const card = {
    ...stored, message: "see evil.com or pat@evil.com at 10:30/11",
    recipient: { ...stored.recipient, name: "Dr.Jones" },
    buyer: { ...stored.buyer, name: "Ann St.John" },
  };
  const code = "ABCD-EFGH-JKLM-NPQR";
  const links = mailLinks(env);
  const { html, text } = giftCard(card, code, { links });

  for (const raw of ["evil.com", "pat@evil", "Dr.Jones", "St.John",
    "10:30", "30/11"]) {
    assert.ok(!String(html).includes(raw), `the HTML holds "${raw}"`);
  }
  assert.match(html, wrapped("evil", ".", "com"), "the dot wrapped");
  assert.match(html, wrapped("pat", "@", "evil"), "the @ wrapped");
  assert.match(html, wrapped("10", ":", "30"), "the colon wrapped");
  assert.match(html, wrapped("30", "/", "11"), "the slash wrapped");
  for (const broken of [`evil.${ZW}com`, `pat@${ZW}evil.${ZW}com`,
    `Dr.${ZW}Jones`, `St.${ZW}John`, `10:${ZW}30/${ZW}11`]) {
    assert.ok(String(text).includes(broken), `the text holds "${broken}"`);
  }

  // The farm's own words and the redeem link are as they were.
  const redeem = redeemUrl(links.site, code);

  assert.ok(String(text).includes(redeem), "the redeem link in the text");
  assert.ok(String(html).includes(redeem), "and in the HTML");
  assert.ok(!(String(text).match(/https?:\/\/\S+/g) || [])
    .some((u) => u.includes(ZW)), "no link of the farm's is broken");
  for (const own of [NO_EXPIRY, NEVER_ACTIVATED]) {
    assert.ok(flat(text).includes(flat(own)), `the farm's line: ${own}`);
  }
});

// --- 28 ---------------------------------------------------------------

test("28. An account with a card order can read its orders.", async (t) => {
  quiet(t);

  const stores = testStores();
  const sentNow = await paid(stores, oneCard());
  const waiting = await paid(stores, oneCard({ on: "2026-11-01" }));
  const customer = await getCustomer(stores, BUYER);
  const { orders: listed } = await account.listOrders(stores, customer,
    { now: later });
  const ids = (orders) => orders.map((o) => o.id).sort();

  assert.deepEqual(ids(listed), ids([sentNow, waiting]),
    "account.listOrders answers both");

  const session = await createSession(stores, BUYER, { now });
  const res = await accountApi(new Request("http://x/api/account/orders", {
    headers: { cookie: `nff_session=${session.id}` },
  }), { stores, now: later, env });

  assert.equal(res.status, 200, "GET /api/account/orders answers");
  assert.deepEqual(ids((await res.json()).orders), ids([sentNow, waiting]),
    "with both orders");
});

// --- 29 ---------------------------------------------------------------

const DELIVERY = {
  method: "delivery", date: "2026-10-08",
  delivery: {
    address1: "1 Main St", town: "Foster", zip: "02825", cooler: "Porch",
  },
};
const figures = (s) => [...s.matchAll(/\$(\d[\d,]*(?:\.\d\d)?)/g)]
  .map(([, d]) => Math.round(Number(d.replaceAll(",", "")) * 100));

// Every refund `m` names is at most the preview's, and one is it.
const assertStated = (m, cents, what) => {
  const said = String(m && m.text).split(/\n|(?<=[.!?])\s+/)
    .filter((s) => /refund/i.test(s));
  const named = said.flatMap(figures);

  assert.ok(named.includes(cents),
    `${what} names $${cents / 100}: ${said.join(" / ")}`);
  assert.ok(named.every((c) => c <= cents),
    `${what} names more: ${said.join(" / ")}`);
};

// Two chickens delivered and a $50 card Robin has added. -> { stores,
// order }
const deliveredWithUsedCard = async () => {
  recordedSquare.forgetFake();

  const { redeemCard } = await lib();
  const stores = testStores();
  const { sent, mail } = outbox();
  const lines = [item(SKU, 2), emailed(50)];
  const first = await place(stores, body(lines, 0, { fulfilment: DELIVERY }));
  const order = await paid(stores, body(lines, first.data.totals.total,
    { fulfilment: DELIVERY }), { mail });

  await redeemCard(stores, {
    code: codeOf(cardMails(to(sent, ROBIN))[0]), email: ROBIN, now: later,
  });

  return { stores, order };
};

const preview = async ({ stores, order }) =>
  (await admin.refundPreview(stores, order.id)).cents;

const subjectIs = (sent, who, re) => to(sent, who)
  .find((m) => re.test(String(m.subject)));

const missedCase = async () => {
  const sale = await deliveredWithUsedCard();
  const { sent, mail } = outbox();

  await admin.markAttempted(sale.stores, sale.order.id, {
    cause: "no-cooler", now: at("2026-10-08", 15), env, mail,
    square: recordedSquare,
  });
  assertStated(subjectIs(sent, BUYER, /couldn't deliver/i),
    await preview(sale), "missedDelivery");
};

const movedCase = async () => {
  const sale = await deliveredWithUsedCard();
  const { sent, mail } = outbox();

  // The weather's miss moves the delivery a week on.
  await admin.markAttempted(sale.stores, sale.order.id, {
    cause: "weather", now: at("2026-10-08", 15), env, mail,
    square: recordedSquare,
  });
  assertStated(subjectIs(sent, BUYER, /moved/i), await preview(sale),
    "movedDelivery");
};

const cancelCases = async () => {
  const farmSale = await deliveredWithUsedCard();
  const farmCents = await preview(farmSale);
  const farmBox = outbox();

  await admin.cancelOrder(farmSale.stores, farmSale.order.id, {
    now: later, env, mail: farmBox.mail, square: recordedSquare,
  });
  assertStated(subjectIs(farmBox.sent, BUYER, /cancel/i), farmCents,
    "orderCancelled, the farm's cancel");

  const ownSale = await deliveredWithUsedCard();
  const ownCents = await preview(ownSale);
  const ownBox = outbox();

  await account.cancelOrder(ownSale.stores,
    await getCustomer(ownSale.stores, BUYER), ownSale.order.id, {
      now: later, env, mail: ownBox.mail, square: recordedSquare,
    });
  assertStated(subjectIs(ownBox.sent, BUYER, /cancel/i), ownCents,
    "orderCancelled, the customer's cancel");
  assertStated(subjectIs(ownBox.sent, FARM, /cancel/i), ownCents,
    "farmOrderCancelled");
};

test("29. Every stated refund is the refund that comes.", async (t) => {
  quiet(t);

  await missedCase();
  await movedCase();
  await cancelCases();
});

// --- 30 ---------------------------------------------------------------

// The farm's notices of the order that name the card.
const noticesOf = (sent, number) => to(sent, FARM)
  .filter((m) => flat(`${m.subject} ${m.text}`).includes(number));

// The notice says what the card lost and gives a real command for it.
const assertOwedSaid = async (notices, what) => {
  const { giftcardsCommand } = await cli();
  const said = notices.map((m) => flat(m.text)).join(" ");
  const [command, action] = said
    .match(/bin\/nff giftcards (\S+)[^.]*?--amount 40\b/) || [];

  assert.ok(notices.length > 0, `${what}: the farm is told`);
  assert.ok(said.includes("$40"), `${what}: $40 not returned: ${said}`);
  assert.ok(command, `${what}: the command for a $40 card`);

  const refusal = await giftcardsCommand(action, [], {
    stores: testStores(), flags: { "dry-run": true }, out: () => {},
    env: cliEnv, now: later,
  }).then(() => "", (error) => String(error.message));

  assert.ok(!refusal.startsWith("Usage:"), `${what}: ${action} is real`);
};

const partialCase = async (how, refund) => {
  const { getCard } = await lib();
  const sale = await sold(how);
  const { sent, mail } = outbox();

  await refund(sale, 4000, mail);
  assert.equal((await getCard(sale.stores, sale.number)).status, "void",
    `${refund.name}: the card void`);
  await assertOwedSaid(noticesOf(sent, sale.number), refund.name);
};

const wholeCase = async () => {
  const sale = await sold();
  const { sent, mail } = outbox();

  await dashboardRefund(sale, 8000, mail);

  const notices = noticesOf(sent, sale.number);

  assert.ok(notices.length > 0, "the whole card: the farm is told");
  assert.ok(!notices.some((m) => /bin\/nff giftcards issue/
    .test(flat(m.text))), "the whole card: nothing owed");
};

test("30. A card voided by a refund made elsewhere leaves nobody short " +
  "without the farm knowing.", async (t) => {
  quiet(t);

  await partialCase({}, dashboardRefund);
  await partialCase({ venmo: true }, paypalRefund);
  await wholeCase();
});
