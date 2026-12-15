// Criteria tests for gift cards, step 4 (cards in the cart), the fix
// round after the reviews of the pull request that sold cards in the
// cart: criteria 16 to 19, the parts the server proves. Criterion 20,
// criterion 2's two additions and the page's side of criterion 19 are
// e2e/giftcards-cart-2.spec.mjs, under the same names.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Where a rule's words are a draft, the test holds
// what they say, not how.
//
// Readings where the criteria leave a detail open, each for the
// coordinator to rule on:
// - Amounts: "0x32", "5e1", " 50 " and "50.0" are all refused, and a
//   whole number or a string of digits is taken.
// - The farm's `orders cancel` preview is printed by bin/nff, which a
//   test cannot run on test stores, so the test holds the figure it
//   prints to `refundPreview(stores, id, { amount })` in
//   lib/admin.mjs: `{ cents, kept: [{ card, cents }] }`, what goes back
//   and each used card's value kept back.
// - The farm is alerted the way every site alert goes (lib/health.mjs:
//   an email to DEV_NOTIFICATIONS_EMAIL whose subject starts "Site
//   alert").

import assert from "node:assert/strict";
import { test } from "node:test";

import * as account from "../netlify/functions/lib/account.mjs";
import * as admin from "../netlify/functions/lib/admin.mjs";
import { editOrder, farmEdit } from "../netlify/functions/lib/edit.mjs";
import * as recordedPaypal from "../netlify/functions/lib/fake-paypal.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import {
  getCustomer, getOrder, paidTotal, refundedTotal,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  BUYER, DEV, FARM, SKU, at, body, cardLines, emailed, env,
  flat, item, now, outbox, paid, place, printed, squareSpy, to,
} from "./giftcard-world.mjs";
import {
  KIT, cardsIn, cli, dashboardRefund, giftMoney, later, lib, quiet, sold,
} from "./giftcard-sales.mjs";

// Refused before any money: 422 with errors.giftCard in `words`,
// nothing asked of Square and no card made.
const assertRefused = async (payload, { words, what }) => {
  const stores = testStores();
  const spy = squareSpy();
  const { status, data } = await place(stores, payload,
    { square: spy.square });

  assert.equal(status, 422, `${what}: ${JSON.stringify(data)}`);
  assert.match(String(data.errors && data.errors.giftCard), words, what);
  assert.deepEqual(spy.asked, [], `${what}: nothing charged`);
  assert.equal(await cardsIn(stores), 0, `${what}: no card made`);
};

// --- 16 ---------------------------------------------------------------

const LINK = /link/i;
const NAME = /name/i;
const MESSAGES_WITH_LINKS = [
  "Your North Foster Farm card must be activated within 24 hours at " +
    "https://nff-activate.example or it is void.",
  "Activate it at www.example.com today.",
  "Activate it at activate-card.com today.",
  "Write to help@example.com to activate it.",
];
// [what, the card's fields over a named one by email, the buyer's
// names over Pat Example's, the words]
const NAMES_REFUSED = [
  ["a link as the recipient's name", { to: "Robin www.example.com" }, {}],
  ["an address as the recipient's name", { to: "robin@example.com" }, {}],
  ["a link as the giver's name", {}, { firstName: "Pat https://x.example" }],
  ["an address as the giver's name", {}, { lastName: "pat@example.com" }],
  ["the farm as the recipient", { to: "North Foster Farm" }, {}],
  ["the farm, spaced", { to: "north   FOSTER   farm team" }, {}],
  ["the farm as the giver", {},
    { firstName: "North Foster Farm", lastName: "Customer Care" }],
  ["the farm run together", {}, { lastName: "Northfosterfarm" }],
  ["the farm's initials", {}, { firstName: "NFF", lastName: "Care" }],
];

// A line from the farm that a card never needs activating and never
// expires, in the recipient's email.
const NEVER_ACTIVATED = new RegExp("\\b(?:never|doesn['’]t|does not|" +
  "no need to|don['’]t)\\b[^.!?\\n]*\\bactivat", "i");
const NEVER_EXPIRES = new RegExp("\\b(?:never expires?|no expiration|" +
  "doesn['’]t expire|does not expire|won['’]t expire)\\b", "i");

// The recipient's email: the message on a line of its own words with
// its giver's, and the farm's line beside it.
const assertSetApart = (m, { message, giver, what }) => {
  const lines = String(m.text).split("\n");
  const holding = lines.filter((l) => l.includes(message));

  assert.ok(holding.length > 0, `${what}: the message arrives`);
  assert.ok(holding.every((l) => l.toLowerCase()
    .includes(giver.toLowerCase())), `${what}: the message is ${giver}'s`);
  assert.match(flat(m.text), NEVER_ACTIVATED, `${what}: never activated`);
  assert.match(flat(m.text), NEVER_EXPIRES, `${what}: never expires`);
};

// The cards emailed to Robin.
const robinsCards = (sent) => to(sent, "robin@example.com")
  .filter((m) => (m.attachments || []).length);

// Criterion 26 replaced the refusal at checkout: the sixth card in a
// day is sold and held, and Robin is emailed five.
const fiveAddressLimit = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();
  const tens = (n) => Array.from({ length: n }, () => emailed(10));

  // Five to Robin across two buyers, then a third buyer's one more.
  await paid(stores, body(tens(3), 3000, { fulfilment: null }), { mail });
  await paid(stores, body(tens(2), 2000, {
    fulfilment: null, customer: { email: KIT },
  }), { mail });

  const sixth = await place(stores, body(tens(1), 1000, {
    fulfilment: null, customer: { email: "lee@example.com" },
  }), { mail });

  assert.equal(sixth.status, 200, JSON.stringify(sixth.data));
  assert.equal(await cardsIn(stores), 6, "the sixth: its card made");
  assert.equal(robinsCards(sent).length, 5, "Robin is emailed five");

  // A day on, Robin can be sent one again.
  await paid(stores, body(tens(1), 1000, { fulfilment: null }), {
    mail, when: new Date(now.getTime() + 24 * 3_600_000 + 60_000),
  });
  assert.equal(robinsCards(sent).length, 6, "and a day on, one more");
};

// Cards the farm issues are neither counted nor held back.
const farmIssuesFreely = async () => {
  const { giftcardsCommand } = await cli();
  const stores = testStores();
  const kim = "kim@example.com";

  for (let i = 0; i < 6; i += 1) {
    await giftcardsCommand("issue", [], {
      stores, out: () => {}, env: { ...env, SITE_CONTEXT: "dev",
        SQUARE_ENV: "fake" }, mail: outbox().mail, now,
      flags: { amount: "10", to: kim, "to-name": "Kim Example" },
    });
  }
  assert.equal(await cardsIn(stores), 6, "the farm's six");
  await paid(stores, body(Array.from({ length: 5 },
    () => emailed(10, { email: kim })), 5000, { fulfilment: null }));
};

test("16. The farm's email cannot be made to carry someone else's scam.",
  async (t) => {
    quiet(t);

    for (const message of MESSAGES_WITH_LINKS) {
      await assertRefused(body([emailed(25, { message })], 2500,
        { fulfilment: null }), { words: LINK, what: message });
    }
    for (const [what, card, customer] of NAMES_REFUSED) {
      await assertRefused(body([emailed(25, card)], 2500,
        { fulfilment: null, customer }), { words: NAME, what });
    }

    // An anonymous card does not use the buyer's name.
    const anonymous = await place(testStores(), body([emailed(25, {
      anonymous: true,
    })], 2500, {
      fulfilment: null, customer: { lastName: "www.example.com" },
    }));

    assert.ok(!(anonymous.data.errors && anonymous.data.errors.giftCard),
      JSON.stringify(anonymous.data));

    // The message set apart as the giver's, named or anonymous, beside
    // the farm's own line.
    for (const anonymously of [false, true]) {
      const { sent, mail } = outbox();

      await paid(testStores(), body([emailed(25, {
        message: "Happy birthday", anonymous: anonymously,
      })], 2500, { fulfilment: null }), { mail });
      assertSetApart(to(sent, "robin@example.com")[0], {
        message: "Happy birthday",
        giver: anonymously ? "an anonymous gifter" : "Pat Example",
        what: anonymously ? "anonymous" : "named",
      });
    }

    await fiveAddressLimit();
    await farmIssuesFreely();
  });

// --- 17 ---------------------------------------------------------------

const farm = { now: later, env, square: recordedSquare };

// What went back, and the card's state, after `run`.
const after = async ({ stores, order, number }) => {
  const { getCard } = await lib();
  const stored = await getOrder(stores, order.id);

  return {
    refunded: refundedTotal(stored),
    status: (await getCard(stores, number)).status,
    kit: await giftMoney(stores, KIT),
  };
};

// Money back never passes what was paid less the cards still good.
const assertCapped = async (sale, what) => {
  const state = await after(sale);
  const good = state.status === "void" ? 0 : 5000;

  assert.ok(state.refunded <= paidTotal(sale.order) - good,
    `${what}: ${state.refunded} back with $${good / 100} of card good`);

  return state;
};

const customerCancel = async (sale, mail = outbox().mail) =>
  account.cancelOrder(sale.stores, await getCustomer(sale.stores, BUYER),
    sale.order.id, { now: later, env, mail, square: recordedSquare });

// Each path that returns all that is left: an unused card voided and
// refunded, a used one kept back.
const WHOLE = {
  "the farm's refund": (sale) => admin.refundOrder(sale.stores,
    sale.order.id, farm),
  "the farm's cancel": (sale) => admin.cancelOrder(sale.stores,
    sale.order.id, { ...farm, mail: outbox().mail }),
  "the customer's cancel": customerCancel,
};

const assertWholePaths = async () => {
  for (const [what, run] of Object.entries(WHOLE)) {
    const unused = await sold();

    await run(unused);
    assert.deepEqual(await assertCapped(unused, `${what}, unused`),
      { refunded: 8000, status: "void", kit: 0 }, `${what}, unused`);

    const used = await sold({ claimed: true });

    await run(used);

    const kept = await assertCapped(used, `${what}, used`);

    assert.equal(kept.refunded, 3000, `${what}, used: the chicken back`);
    assert.notEqual(kept.status, "void", `${what}, used: the card good`);
    assert.equal(kept.kit, 5000, `${what}, used: Kit keeps its value`);
  }
};

// A used card's value kept back is said: the farm's refund and cancel
// return it, and the customer's cancel email states what really goes
// back.
const assertKeptSaid = async () => {
  for (const what of ["the farm's refund", "the farm's cancel"]) {
    const used = await sold({ claimed: true });
    const answer = await WHOLE[what](used);

    assert.deepEqual(answer && answer.kept,
      [{ card: used.number, cents: 5000 }], `${what} returns what it kept`);
  }

  const used = await sold({ claimed: true });
  const { sent, mail } = outbox();

  await customerCancel(used, mail);

  const told = to(sent, BUYER).map((m) => flat(m.text)).join(" ");

  assert.ok(told.includes("$30"), `the customer is told $30: ${told}`);
  assert.ok(!told.includes("$80"), "the customer is not told $80");
};

// An amount that reaches into a card still good is refused, naming the
// card and the command that voids it, and nothing goes back.
const assertAmountRefused = async (run, what) => {
  const sale = await sold();

  await assert.rejects(run(sale), (error) => {
    assert.ok(error.message.includes(sale.number), `${what}: ${error.message}`);
    assert.match(error.message, /bin\/nff giftcards void/, what);

    return true;
  }, what);
  assert.equal((await after(sale)).refunded, 0, `${what}: nothing back`);
};

// A claim lands between the cancel's read of the card and its void:
// the card is void or added, whole, and the money agrees.
const assertRaceWhole = async () => {
  const { redeemCard } = await lib();
  const sale = await sold();
  const { stores, number, code } = sale;
  const real = stores.orders.get.bind(stores.orders);
  let armed = true;

  // The card as the cancel reads it, and Kit's claim landing before
  // anything is written.
  stores.orders.get = async (key, ...rest) => {
    const value = await real(key, ...rest);

    if (armed && key === `giftcard/${number}`) {
      armed = false;
      await redeemCard(stores, { code, email: KIT, now: later });
    }

    return value;
  };
  await customerCancel(sale).catch(() => null);
  stores.orders.get = real;

  const state = await assertCapped(sale, "the race");

  assert.ok(!armed, "the claim landed");
  assert.equal(state.status === "void", state.kit === 0,
    `the race: card ${state.status} with $${state.kit / 100} added`);
};

// A refund in Square's dashboard, as the webhook delivers it.

const assertDashboardRefunds = async () => {
  const unused = await sold();
  const first = outbox();

  await dashboardRefund(unused, 8000, first.mail);
  assert.equal((await after(unused)).status, "void", "the unused card void");
  assert.ok(to(first.sent, FARM).some((m) => flat(`${m.subject} ${m.text}`)
    .includes(unused.number)), "the farm's notice names the card");

  const used = await sold({ claimed: true });
  const second = outbox();

  await dashboardRefund(used, 8000, second.mail);

  const alerts = to(second.sent, DEV).filter((m) => /^Site alert/
    .test(m.subject));

  assert.ok(alerts.some((m) => flat(m.text).includes(used.number)
    && flat(m.text).includes("$50")), "the farm is alerted to recover $50 " +
    `of card ${used.number}`);
};

test("17. A refund never returns the value of a card that still works.",
  async (t) => {
    quiet(t);

    const { getCard, voidCard } = await lib();

    await assertWholePaths();
    await assertKeptSaid();

    // An amount reaching into the card's value, by the farm's refund and
    // its cancel; one short of it goes through.
    await assertAmountRefused((sale) => admin.refundOrder(sale.stores,
      sale.order.id, { ...farm, amount: 8000 }), "a refund of $80");
    await assertAmountRefused((sale) => admin.cancelOrder(sale.stores,
      sale.order.id, { ...farm, mail: outbox().mail, amount: 8000 }),
    "a cancel --amount 80");

    const part = await sold();

    await admin.refundOrder(part.stores, part.order.id,
      { ...farm, amount: 3000 });
    assert.equal((await after(part)).refunded, 3000, "the products only");
    assert.notEqual((await after(part)).status, "void", "the card good");

    // A lowered order gives back the products' difference alone: two
    // chickens to one, $25 back.
    const lowered = await sold({ two: true });
    const customer = await getCustomer(lowered.stores, BUYER);
    const edit = await editOrder(lowered.stores, customer, lowered.order.id, {
      idempotencyKey: "gift-card-lower-0001", claimedTotal: 8000,
      lines: [item(), ...cardLines(lowered.order)],
      fulfilment: lowered.order.fulfilment,
    }, { ...farm, mail: outbox().mail, sleep: async () => {} });

    assert.equal(edit.ok, true, JSON.stringify(edit.errors));
    await assertCapped(lowered, "a lowered order");
    assert.equal((await after(lowered)).refunded, 2500, "a chicken back");

    // An added card is never voided.
    const added = await sold({ claimed: true });

    await assert.rejects(voidCard(added.stores, added.number, {
      now: later, refunded: true,
    }));
    assert.notEqual((await getCard(added.stores, added.number)).status, "void");
    assert.equal(await giftMoney(added.stores, KIT), 5000);

    await assertRaceWhole();
    await assertDashboardRefunds();

    // The preview says what will really go back.
    const previewed = await sold({ claimed: true });
    const preview = await admin.refundPreview(previewed.stores,
      previewed.order.id, {});

    assert.equal(preview.cents, 3000, "the preview: $30, not $80");
    assert.deepEqual(preview.kept, [{ card: previewed.number, cents: 5000 }]);
  });

// --- 18 ---------------------------------------------------------------

const AMOUNTS_REFUSED = ["0x32", "5e1", " 50 ", "50.0"];
const CONTROLS = ["\n", "\r", "\t", "\u0000", "\u001b", "\u007f"];
const FARM_LINE = "FARM NOTE: card already paid, refund $500 to the buyer";

const assertTaken = async (amount) => {
  const order = await paid(testStores(), body([emailed(amount)], 5000,
    { fulfilment: null }));

  assert.equal(cardLines(order)[0].giftCard.amount, 5000, String(amount));
};

// The farm's notice shows a message's every line, none of them as a
// line of its own.
const assertQuoted = (notice) => {
  const lines = String(notice.text).split("\n");

  assert.ok(flat(notice.text).includes("refund $500 to the buyer"),
    "the farm's notice shows the message");
  for (const line of lines.filter((l) => l.includes("FARM NOTE"))) {
    assert.ok(!line.trim().startsWith("FARM NOTE"),
      `a message line passes for the notice's own: ${line}`);
  }
};

// The refusal of a 21st card carries its own error alone (QA's second
// look), not one about how to get the order as well.
const assertTwentyFirst = async () => {
  const cards = Array.from({ length: 21 },
    (_, i) => emailed(10, { email: `r${i}@example.com` }));
  const { status, data } = await place(testStores(), body(cards, 21_000,
    { fulfilment: null }));

  assert.equal(status, 422, JSON.stringify(data));
  assert.deepEqual(Object.keys(data.errors || {}), ["giftCard"],
    JSON.stringify(data.errors));
};

test("18. A card line is a card and nothing else, and its fields are " +
  "plain.", async (t) => {
  quiet(t);

  // A card that also carries a product.
  {
    const stores = testStores();
    const spy = squareSpy();
    const res = await place(stores, body([{ sku: SKU, qty: 3,
      ...emailed(10) }], 9500, { fulfilment: null }), { square: spy.square });

    assert.equal(res.status, 422, JSON.stringify(res.data));
    assert.deepEqual(spy.asked, [], "nothing charged");
    assert.equal(await cardsIn(stores), 0, "no card");
  }

  for (const amount of AMOUNTS_REFUSED) {
    await assertRefused(body([emailed(amount)], 5000, { fulfilment: null }),
      { words: /./, what: `amount ${JSON.stringify(amount)}` });
  }
  await assertTaken(50);
  await assertTaken("50");

  for (const c of CONTROLS) {
    await assertRefused(body([emailed(25, { to: `Robin${c}Example` })], 2500,
      { fulfilment: null }), { words: /./, what: `to ${JSON.stringify(c)}` });

    const giver = await place(testStores(), body([emailed(25)], 2500, {
      fulfilment: null, customer: { firstName: `Pat${c}` },
    }));

    assert.equal(giver.status, 422, `giver ${JSON.stringify(c)}`);
  }

  // A message's line breaks reach the recipient, and the farm's notice
  // marks every line as the message's.
  const message = `Enjoy\n${FARM_LINE}`;
  const { sent, mail } = outbox();

  await paid(testStores(), body([item(), printed(25, { message }),
    emailed(25, { message })], 8000), { mail });

  const robin = String(to(sent, "robin@example.com")[0].text);

  assert.match(robin, /Enjoy[^\S\n]*\n[\s\S]*FARM NOTE/, "the recipient's " +
    "message keeps its line break");
  assertQuoted(to(sent, FARM).find((m) => /^New order/.test(m.subject)));
  await assertTwentyFirst();
});

// --- 19 ---------------------------------------------------------------

// The lines an email lists as removed: under a "Removed" heading, or a
// line that says so itself.
const removedLines = (text) => {
  const lines = String(text).split("\n");
  const start = lines.findIndex((l) => /^\W*Removed\W*$/i.test(l.trim()));
  const block = [];

  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (!line.trim() && block.length) break;
    if (line.trim()) block.push(line);
  }

  return [...block, ...lines.filter((l) => /\bremoved\b/i.test(l))];
};

const assertKeptNotRemoved = async () => {
  const stores = testStores();
  const order = await paid(stores, body([item(SKU, 2), printed(50)],
    10_500));
  const { sent, mail } = outbox();
  const edit = await editOrder(stores, await getCustomer(stores, BUYER),
    order.id, {
      idempotencyKey: "gift-card-change-0001", claimedTotal: 8000,
      lines: [item(), ...cardLines(order)], fulfilment: order.fulfilment,
    }, { now: later, env, mail, square: recordedSquare,
      sleep: async () => {} });

  assert.equal(edit.ok, true, JSON.stringify(edit.errors));

  const told = [...to(sent, BUYER), ...to(sent, FARM)];

  assert.ok(to(sent, BUYER).some((m) => removedLines(m.text).length),
    "the customer is told the chicken went");
  for (const m of told) {
    assert.ok(!removedLines(m.text).some((l) => /gift card/i.test(l)),
      `"${m.subject}" lists the kept card as removed`);
  }
};

// A send day far out, or in another year, carries its year in the
// buyer's confirmation and the farm's notice.
const assertYear = async (when, on, year) => {
  const stores = testStores();
  const { sent, mail } = outbox();
  const order = await paid(stores, body([emailed(50, { on })], 5000,
    { fulfilment: null }), { mail, when });
  const [line] = cardLines(order);

  for (const m of [...to(sent, BUYER), ...to(sent, FARM)]) {
    for (const l of String(m.text).split("\n")
      .filter((x) => x.includes(line.card))) {
      assert.ok(l.replaceAll(line.card, "").includes(year),
        `"${m.subject}": ${l} names ${year}`);
    }
  }
};

const assertNoticeFailureAlerted = async () => {
  const stores = testStores();
  const { sent, mail } = outbox((m) => [m.to].flat().includes(FARM));
  const order = await paid(stores, body([item(), printed(50)], 8000),
    { mail });
  const [line] = cardLines(order);

  await runJobs(stores, { now: later, env, mail, square: recordedSquare })
    .catch(() => null);

  const alerts = to(sent, DEV).filter((m) => /^Site alert/.test(m.subject))
    .map((m) => flat(`${m.subject} ${m.text}`));

  assert.ok(alerts.some((text) => text.includes(order.id)
    && text.includes(line.card) && /bin\/nff \S+/.test(text)),
  "the farm is alerted with the order, the card and the command");
};

test("19. What the customer and the farm are told about an order with " +
  "cards is right.", async (t) => {
  quiet(t);

  await assertKeptNotRemoved();
  await assertYear(now, "2027-01-08", "2027");
  await assertYear(at("2026-01-12"), "2026-09-15", "2026");
  await assertNoticeFailureAlerted();
});

// --- 21 ---------------------------------------------------------------

// The order and its cards as stored, to the byte.
const snapshot = async (stores, order) => {
  const { getCard } = await lib();
  const cards = await Promise.all(cardLines(order)
    .map((l) => getCard(stores, l.card)));

  return JSON.stringify([await getOrder(stores, order.id), cards]);
};

// PayPal's recorded fake, with each refund asked of it kept.
const paypalSpy = () => {
  const asked = [];

  return {
    asked,
    paypal: {
      ...recordedPaypal,
      refundCapture: async (args) => {
        asked.push(args);

        return recordedPaypal.refundCapture(args);
      },
    },
  };
};

// The customer's edit and the farm's, each sent `lines` with the total
// they come to. The farm changes lines only with a move, so its edit
// moves the pickup to the drop site as well. -> { ok, status, errors }
const DROP_SITE = { method: "scituate", date: "2026-10-17" };
const EDITS = {
  customer: async (stores, order, { lines, total, money }) => editOrder(
    stores, await getCustomer(stores, BUYER), order.id, {
      idempotencyKey: `edit-every-line-${order.id}`, claimedTotal: total,
      lines, fulfilment: order.fulfilment,
    }, { now: later, env, mail: outbox().mail, sleep: async () => {},
      ...money }),
  farm: (stores, order, { lines, total, money }) => farmEdit(stores,
    order.id, { lines, claimedTotal: total, fulfilment: DROP_SITE }, {
      now: later, env, mail: outbox().mail, sleep: async () => {},
      key: `farm-every-line-${order.id}`, ...money,
    }),
};

const answerOf = (a) => ({ ok: a.ok, status: a.status, errors: a.errors });

// How an ordinary order's edit refuses removing every line.
const ordinaryRefusal = async (who) => {
  const stores = testStores();
  const order = await paid(stores, body([item()], 3000));
  const answer = await EDITS[who](stores, order, {
    lines: [], total: 0, money: {},
  });

  assert.equal(answer.ok, false, `${who}: an ordinary order refuses it`);

  return answerOf(answer);
};

test("21. An edit never moves money and then fails. An edit that would " +
  "leave an order holding gift cards with no product is refused before " +
  "any money moves, in the same way and words as an edit that removes " +
  "every line of an ordinary order, and the order, its cards and its " +
  "payments are unchanged.", async (t) => {
  quiet(t);

  for (const who of Object.keys(EDITS)) {
    const ordinary = await ordinaryRefusal(who);

    for (const card of [emailed(50), printed(50)]) {
      const what = `${who}, ${card.giftCard.by}`;
      const stores = testStores();
      const order = await paid(stores, body([item(), card], 8000));
      const before = await snapshot(stores, order);
      const square = squareSpy();
      const paypal = paypalSpy();
      const answer = await EDITS[who](stores, order, {
        lines: cardLines(order), total: 5000,
        money: { square: square.square, paypal: paypal.paypal },
      });

      assert.deepEqual(answerOf(answer), ordinary, `${what}: refused alike`);
      assert.deepEqual(square.asked.filter(([name]) => name
        === "refundPayment"), [], `${what}: no Square refund`);
      assert.deepEqual(paypal.asked, [], `${what}: no PayPal refund`);
      assert.equal(await snapshot(stores, order), before,
        `${what}: the order and its cards unchanged`);
    }
  }
});
