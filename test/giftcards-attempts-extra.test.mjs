// The implementer's own tests for the third round of gift cards, step
// 2 (#1029): the attempt lock's parts that criteria 21 and 22 do not
// reach, the copy deck's words for a balance that changed under a card
// order, and a grant's email key across a move to a new address.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import terms from "../data/delivery.json" with { type: "json" };
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import {
  ATTEMPT_STALE_MS, IN_FLIGHT, lockAttempt, sweepAttempts, unlockAttempt,
} from "../netlify/functions/lib/attempts.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import {
  GIFT_CARD, getLedger, grantCredit, grantGiftCard, mergeLedger,
  spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { joinGroup, setGroupCode } from "../netlify/functions/lib/groups.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const TZ = terms.timeZone;
const now = instant("2026-11-02", 9, 0, TZ);
const EMAIL = "pat@example.com";
const KEY = "4f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f";
const FROM = { group: "vff", round: "2026-10-25", kind: "share" };
const later = (ms) => new Date(now.getTime() + ms);

// A $55 order of the group's round, as the page sends it.
const body = (claimedTotal, use) => ({
  idempotencyKey: KEY, attempt: 1,
  customer: {
    firstName: "Pat", lastName: "Example", email: EMAIL,
    phone: "401-555-0100", contact: "call",
  },
  lines: [{ sku: "NFF-CHK-WHL-35-39", qty: 2 }],
  fulfilment: { method: "scheduled", occurrence: "36TS-261122" },
  claimedTotal, use,
  payment: { method: "card", sourceId: "cnon:tok" },
});

// Our own Square module's interface, paying every card, as the
// criteria tests fake it.
const square = {
  createOrder: async () => ({ squareOrderId: "SQO", customerId: "CUST" }),
  createPayment: async () => ({
    squarePaymentId: "PAY", status: "COMPLETED", receiptUrl: null,
    brand: "VISA", last4: "4242", wallet: null,
  }),
  findPaid: async () => null,
};

const send = async (stores, payload, cookie, options = {}) => {
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify(payload),
  }), {
    stores, now, square, sleep: async () => {},
    env: { SQUARE_ENV: "fake", PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE },
    mail: async () => ({ id: "m", driver: "test" }),
    ...options,
  });

  return { status: res.status, data: await res.json() };
};

// Pat signed in, a member, with $10 of store credit and a $30 gift
// card.
const member = async () => {
  const stores = testStores();

  await setGroupCode(stores, "vff", { code: "GYM-2026", now });

  const session = await createSession(stores, EMAIL, { now });

  await joinGroup(stores, EMAIL, "vff", { now });
  await grantCredit(stores, EMAIL, {
    amount: 1_000, from: FROM, now, timeZone: TZ,
  });
  await grantGiftCard(stores, EMAIL, {
    amount: 3_000, card: "GC-AAAA-BBBB", now,
  });

  return { stores, cookie: `nff_session=${session.id}` };
};

describe("a balance that changed under a card order", () => {
  // The page priced each with the whole balance, then another order
  // spent part of it. (2026-12-15: every case says "credit", criterion
  // 1 of test/one-credit.test.mjs.)
  const CASES = [
    ["store credit", { credit: true }, 4_500, [["credit", 500]],
      "Your credit changed"],
    ["gift card money", { giftCard: true }, 2_500, [[GIFT_CARD, 1_000]],
      "Your credit changed"],
    ["both", { credit: true, giftCard: true }, 1_500,
      [["credit", 500], [GIFT_CARD, 1_000]], "Your credit changed"],
  ];

  for (const [what, use, claimed, spends, opening] of CASES) {
    it(`says so in the copy deck's words: ${what}`, async () => {
      const { stores, cookie } = await member();

      for (const [kind, amount] of spends) {
        await spendCredit(stores, EMAIL, {
          orderId: "OTHER", amount, now, kind,
        });
      }

      const { status, data } = await send(stores, body(claimed, use), cookie);

      assert.equal(status, 422, JSON.stringify(data));
      assert.equal(data.errors.total, `${opening} since this page loaded. ` +
        "Check the new total, then place your order again.");
    });
  }
});

describe("the attempt lock", () => {
  it("refuses a second attempt while the first is under way", async () => {
    const stores = testStores();
    const first = await lockAttempt(stores, KEY, now);

    assert.ok(first);
    assert.equal(await lockAttempt(stores, KEY, now), null);
    assert.equal(await lockAttempt(stores, KEY, later(1_000)), null);
  });

  it("is taken over once the first is past going stale", async () => {
    const stores = testStores();

    await lockAttempt(stores, KEY, now);
    assert.ok(await lockAttempt(stores, KEY, later(ATTEMPT_STALE_MS)));
  });

  it("answers an order still held when its budget runs short: try again",
    async () => {
      const { stores, cookie } = await member();

      await lockAttempt(stores, KEY, now);

      // No budget to spare for waiting: answered at once.
      const { status, data } = await send(stores, body(5_500, {}), cookie, {
        deadline: Date.now() + 5_000,
      });

      assert.equal(status, 503);
      assert.equal(data.retryable, true);
      assert.equal(data.message, IN_FLIGHT);
    });

  it("waits for the attempt under way, then places the order", async () => {
    const { stores, cookie } = await member();
    const held = await lockAttempt(stores, KEY, now);

    setTimeout(() => {
      unlockAttempt(stores, KEY, held, { id: "ORDER", from: null });
    }, 250);

    const { status, data } = await send(stores, body(5_500, {}), cookie);

    assert.equal(status, 200, JSON.stringify(data));
  });

  it("goes when nothing is held, and keeps whose ledger holds", async () => {
    const { stores } = await member();
    const gone = await lockAttempt(stores, KEY, now);

    await unlockAttempt(stores, KEY, gone, { id: "ORDER", from: EMAIL });
    assert.equal(await stores.orders.get(`attempt/${KEY}`), null);

    await spendCredit(stores, EMAIL, { orderId: "ORDER", amount: 500, now });

    const kept = await lockAttempt(stores, KEY, now);

    await unlockAttempt(stores, KEY, kept, { id: "ORDER", from: EMAIL });

    const record = await stores.orders.get(`attempt/${KEY}`);

    assert.equal(record.busy, false);
    assert.equal(record.from, EMAIL);
    // The next attempt is told whose ledger it was.
    assert.equal((await lockAttempt(stores, KEY, now)).from, EMAIL);
  });

  it("is swept a day on, and not before", async () => {
    const stores = testStores();
    const lock = await lockAttempt(stores, KEY, now);
    const DAY = 86_400_000;

    await stores.orders.set(`attempt/${KEY}`, {
      ...lock, busy: false, from: EMAIL,
    });
    assert.deepEqual(await sweepAttempts(stores, {
      now: later(DAY - 1), olderThan: DAY,
    }), []);
    assert.deepEqual(await sweepAttempts(stores, {
      now: later(DAY + 1), olderThan: DAY,
    }), [`attempt/${KEY}`]);
  });
});

describe("a grant's email key", () => {
  it("is the grant's own, the same after a move", async () => {
    const stores = testStores();
    const NEW = "pat.new@example.com";
    const keys = [];
    const mail = async (message) => {
      keys.push(message.idempotencyKey);

      return { id: `m${keys.length}`, driver: "test" };
    };

    await grantCredit(stores, EMAIL, {
      amount: 1_000, from: FROM, now, timeZone: TZ,
    });

    const [grant] = (await getLedger(stores, EMAIL)).entries;

    await mergeLedger(stores, EMAIL, NEW, { now });
    await tellGrants(stores, NEW, { now, mail, env: {} });
    assert.deepEqual(keys, [`credit-granted/${grant.noticeKey}`]);
    assert.ok(grant.noticeKey);
  });
});
