// The implementer's own tests for the third fix round of gift cards in
// the cart (#1029, step 4), beside the criteria tests in
// giftcards-cart-4.test.mjs: a card counted once, the held list and the
// jobs' reminder, each write logged masked, a card line sent back with
// its send time, and the refund refusal's words.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { cardChange } from "../assets/scripts/order/lib/gift-lines.mjs";
import { reachesCards } from "../netlify/functions/lib/admin.mjs";
import {
  alertHeld, heldCards, heldKey,
} from "../netlify/functions/lib/giftcard-held.mjs";
import { takeSend } from "../netlify/functions/lib/giftcard-limit.mjs";
import { swapCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  body, cardLines, emailed, env, now, outbox, paid,
} from "./giftcard-world.mjs";
import { alertsOf } from "./giftcard-sales.mjs";

const ROBIN = "robin@example.com";
const HOUR_MS = 3_600_000;
const hoursOn = (hours) => new Date(now.getTime() + hours * HOUR_MS);

// The JSON lines `level` wrote while `run` ran. -> [record]
const logged = async (t, run, level = "info") => {
  const lines = [];

  t.mock.method(console, level, (line) => lines.push(String(line)));
  await run();

  return lines.map((line) => JSON.parse(line));
};

// Six cards to Robin in one order: the sixth held. -> { stores, sent,
// mail, held }
const sixToRobin = async () => {
  const stores = testStores();
  const { sent, mail } = outbox();
  const order = await paid(stores, body(Array.from({ length: 6 },
    () => emailed(10)), 6000, { fulfilment: null }), { mail });

  return { stores, sent, mail, held: cardLines(order).at(-1).card };
};

describe("a card counted once", () => {
  it("goes on its first count, writing and logging nothing", async (t) => {
    const stores = testStores();

    await takeSend(stores, ROBIN, { card: "2026-001", now });

    const before = await stores.orders.list("giftcard-sent/");
    const events = await logged(t, async () => {
      assert.deepEqual(await takeSend(stores, ROBIN, {
        card: "2026-001", now: hoursOn(1),
      }), { sent: true, first: false });
    });
    const [{ key }] = before;

    assert.equal(events.length, 0);
    assert.equal((await stores.orders.get(key)).sends.length, 1);
  });
});

describe("the held list", () => {
  it("lists a held card, and drops one sent another way", async (t) => {
    const w = await sixToRobin();

    assert.deepEqual((await heldCards(w.stores)).held.map((h) => h.number),
      [w.held]);

    await swapCard(w.stores, w.held, (card) => ({
      ...card, status: "voided",
    }));
    assert.deepEqual(await heldCards(w.stores),
      { held: [], stale: [w.held] });

    const events = await logged(t, () => alertHeld(w.stores, {
      env, mail: w.mail, now: hoursOn(30),
    }));

    assert.equal(await w.stores.orders.get(heldKey(w.held)), null);
    assert.deepEqual(events.map((e) => e.event), ["giftcard.held_cleared"]);
  });
});

describe("the jobs' reminder", () => {
  it("is logged, masked, and stamps the day", async (t) => {
    const w = await sixToRobin();
    const events = await logged(t, () => alertHeld(w.stores, {
      env, mail: w.mail, now: hoursOn(25),
    }));
    const reminded = events.find((e) => e.event === "giftcard.held_alerted");

    assert.ok(reminded, "logged");
    assert.equal(reminded.held, 1);
    assert.equal(reminded.before, null);
    assert.ok(!JSON.stringify(events).includes(ROBIN), "masked");
    assert.equal(alertsOf(w.sent, "giftcard.held").length, 2,
      "the hold's alert, then the reminder");
    assert.equal(await alertHeld(w.stores, {
      env, mail: w.mail, now: hoursOn(30),
    }), 0, "not again that day");
  });

  it("waits until a card has been held a day", async () => {
    const w = await sixToRobin();

    assert.equal(await alertHeld(w.stores, {
      env, mail: w.mail, now: hoursOn(23),
    }), 0);
  });
});

describe("a card line sent back from the account", () => {
  it("may carry its send time", () => {
    const line = {
      card: "2026-001", giftCard: { by: "email", to: "Robin", on: "x" },
    };
    const back = { ...line, giftCard: { ...line.giftCard, sentAt: "t" } };
    const moved = { ...line, giftCard: { ...line.giftCard, on: "y" } };

    assert.equal(cardChange([line], [back]), null);
    assert.notEqual(cardChange([line], [moved]), null);
  });
});

describe("a refund that reaches cards still good", () => {
  const one = [{ card: "2026-001", cents: 2500 }];
  const two = [...one, { card: "2026-002", cents: 2500 }];

  it("says what may go back instead", () => {
    assert.match(reachesCards(3000, one, 500),
      /, which still works\. Refund at most \$5, or void the card first: /);
  });

  it("agrees with two cards, and names no $0", () => {
    const words = reachesCards(5000, two, 0);

    assert.match(words, /, which still work\. Void the cards first: /);
    assert.doesNotMatch(words, /\$0\b/);
  });
});
