// The implementer's own tests for the third round of gift cards, step
// 2 (#1029): the copy deck's words for a balance that changed under a card
// order, and a grant's email key across a move to a new address.
// (2026-12-16: the attempt lock's tests went with lib/attempts.mjs, in
// phase 5 of #1044; criteria 8, 11 and 28 of the checkout job take
// their place, in test/job-checkout.test.mjs and its second file.)

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import terms from "../data/delivery.json" with { type: "json" };
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { renameCustomer } from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import {
  GIFT_CARD, getLedger, grantCredit, grantGiftCard, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { joinGroup, setGroupCode } from "../netlify/functions/lib/groups.mjs";
import { saveCustomer } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const TZ = terms.timeZone;
const now = instant("2026-11-02", 9, 0, TZ);
const EMAIL = "pat@example.com";
const KEY = "4f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f";
const FROM = { group: "vff", round: "2026-10-25", kind: "share" };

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

    // The move, by the farm's rename (2026-12-16: mergeLedger, which
    // the merge's criterion 38 removes).
    await saveCustomer(stores, { email: EMAIL, name: "Pat" });
    await renameCustomer(stores, EMAIL, NEW, {
      apply: true, now, by: "tester",
      env: { SQUARE_ENV: "fake", SITE_CONTEXT: "dev", MAIL_DRIVER: "log" },
    });
    await tellGrants(stores, NEW, { now, mail, env: {} });
    assert.deepEqual(keys, [`credit-granted/${grant.noticeKey}`]);
    assert.ok(grant.noticeKey);
  });
});
