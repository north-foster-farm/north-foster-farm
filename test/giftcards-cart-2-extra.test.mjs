// The implementer's own tests for the fix rounds of gift cards in the
// cart (#1029, step 4), beside the criteria tests in
// giftcards-cart-2.test.mjs and giftcards-cart-3.test.mjs: the
// plain-words helpers, the year on a far send day, the count of cards
// to one inbox, and the writes the rounds add, each logged masked.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cardWhere } from "../assets/scripts/order/lib/gift-lines.mjs";
import {
  farmNamed, giverError, linked, mixedName, multiline, plainMessage,
  plainText,
  recipientError,
} from "../assets/scripts/order/lib/gift-plain.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import * as admin from "../netlify/functions/lib/admin.mjs";
import * as fake from "../netlify/functions/lib/fake-square.mjs";
import {
  forgetSent, inboxOf, sentKey, takeSend,
} from "../netlify/functions/lib/giftcard-limit.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  TODAY, at, body, cardLines, emailed, env, item, now, outbox, paid,
} from "./giftcard-world.mjs";
import { cli, sold } from "./giftcard-sales.mjs";

// The JSON lines `level` wrote while `run` ran. -> [record]
const logged = async (t, run, level = "info") => {
  const lines = [];

  t.mock.method(console, level, (line) => lines.push(String(line)));
  await run();

  return lines.map((line) => JSON.parse(line));
};

describe("a card's plain words", () => {
  it("finds a link, an address or a phone number", () => {
    for (const text of ["https://x.example", "go to www.example.com",
      "pat@example.com", "activate-card.com now", "see example.org.",
      "evil dot com", "Call 401 555 0199", "at 10.0.0.1"]) {
      assert.ok(linked(text), text);
    }
    for (const text of ["Happy birthday!", "Meet @ noon", "e.g. eggs",
      "J.R. Example", "Love, Pat", "Thanks.Me and Dad", "Here's $25.00"]) {
      assert.ok(!linked(text), text);
    }
  });

  it("finds a name posing as the farm, and lets the rest by", () => {
    for (const text of ["North Foster Farm", "north  FOSTER farm",
      "N.o.r.t.h F.o.s.t.e.r F.a.r.m", "Pаt", "nff"]) {
      assert.ok(farmNamed(text) || mixedName(text), text);
    }
    for (const text of ["Jane Foster", "The North Fosters", "Олена",
      "José"]) {
      assert.ok(!farmNamed(text) && !mixedName(text), text);
    }
  });

  it("keeps a message's line feeds and finds every other break", () => {
    assert.equal(plainMessage(" Hi\r\nthere​ "), "Hi\nthere");
    assert.equal(plainText("Ｐａ­t"), "Pat");
    assert.ok(multiline("a\tb"));
    assert.ok(!multiline("a\nb", { message: true }));
    assert.ok(multiline("a\rb", { message: true }));
  });

  it("names the field it refuses", () => {
    assert.match(recipientError("Robin\nExample"), /recipient's name/);
    assert.match(giverError({ firstName: "Pat", lastName: "NFF" }),
      /Your name/);
    assert.equal(giverError({ firstName: "Pat", lastName: "Example" }),
      null);
  });
});

describe("a send day far out", () => {
  const card = (on) => ({ by: "email", to: "Robin", email: "r@x.co", on });

  it("is written with its year half a year on, or in another year", () => {
    assert.match(cardWhere(card("2027-01-08"), "2026-12-20"), /, 2027$/);
    assert.match(cardWhere(card("2026-09-15"), "2026-01-12"), /, 2026$/);
    assert.doesNotMatch(cardWhere(card("2026-10-09"), "2026-10-06"),
      /, 2026/);
  });
});

describe("the count of cards emailed to one inbox", () => {
  it("folds an inbox's spellings into one", () => {
    assert.equal(inboxOf(" Robin+x@Example.com"), "robin@example.com");
    assert.equal(inboxOf("r.o.bin+y@googlemail.com"), "robin@gmail.com");
    assert.equal(inboxOf("r.o.bin@example.com"), "r.o.bin@example.com");
    assert.equal(sentKey("ROBIN@gmail.com"),
      `giftcard-sent/${addressHash("robin@gmail.com")}`);
  });

  it("is taken five times a day, logged masked, then held", async (t) => {
    const stores = testStores();
    const take = (card) => takeSend(stores, "robin@example.com",
      { card, now });
    const events = await logged(t, async () => {
      for (const card of ["1", "2", "3", "4", "5"]) await take(card);
    });

    assert.deepEqual(await take("6"), { sent: false, first: true });
    assert.deepEqual(await take("7"), { sent: false, first: false });
    assert.equal(events.length, 5);
    assert.deepEqual(events.map((e) => e.after.cards), [1, 2, 3, 4, 5]);
    assert.ok(events.every((e) => e.event === "giftcard.sent_count"
      && !JSON.stringify(e).includes("robin")
      && e.target !== sentKey("robin@example.com")));
  });

  it("is forgotten by the jobs 48 hours on, logged", async (t) => {
    const stores = testStores();

    await takeSend(stores, "robin@example.com", { card: "1", now });

    const later = new Date(now.getTime() + 48 * 3_600_000);
    const events = await logged(t, () => forgetSent(stores, { now: later }));

    assert.deepEqual(await stores.orders.list("giftcard-sent/"), []);
    assert.equal(events[0].event, "giftcard.sent_forgotten");
    assert.ok(!JSON.stringify(events[0]).includes("robin"));
  });
});

describe("a held card sent by the farm", () => {
  it("is logged with who sent it, and refused when not owed", async (t) => {
    const { giftcardsCommand } = await cli();
    const stores = testStores();
    const { mail } = outbox();
    const order = await paid(stores, body(Array.from({ length: 6 },
      () => emailed(10)), 6000, { fulfilment: null }), { mail });
    const held = cardLines(order).at(-1).card;
    const run = (number) => giftcardsCommand("send", [number], {
      stores, out: () => {}, mail, now,
      env: { ...env, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" },
    });
    const events = await logged(t, () => run(held));
    const sent = events.find((e) => e.event === "giftcard.send");

    assert.deepEqual([sent.card, typeof sent.by, sent.after], [held, "string",
      { held: false }]);
    await assert.rejects(run(held), /isn't waiting to be emailed/);
  });
});

describe("a refund's void of a card nobody used", () => {
  it("is logged as the refund's, with no address", async (t) => {
    const stores = testStores();
    const order = await paid(stores, body([item(),
      emailed(50, { email: "kit@example.com" })], 8000));
    const [line] = cardLines(order);
    const events = await logged(t, () => admin.refundOrder(stores, order.id,
      { now: at(TODAY, 10), env, square: fake }));
    const voided = events.find((e) => e.event === "giftcard.void");

    assert.deepEqual([voided.card, voided.refunded, voided.by],
      [line.card, true, "farm"]);
    assert.ok(!JSON.stringify(voided).includes("kit@example.com"));
  });

  it("from PayPal is logged as PayPal's", async (t) => {
    const { paypalRefund } = await import("./giftcard-sales.mjs");
    const sale = await sold({ venmo: true });
    const events = await logged(t, () => paypalRefund(sale, 8000,
      outbox().mail));
    const voided = events.find((e) => e.event === "giftcard.void");

    assert.deepEqual([voided.card, voided.by], [sale.number, "paypal"]);
    assert.ok(!JSON.stringify(voided).includes("kit@example.com"));
  });
});
