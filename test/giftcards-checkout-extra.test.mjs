// The implementer's own tests for gift cards, step 2 (#1029): the
// parts the criteria tests (giftcards-checkout.test.mjs) do not reach.
// The strict `use`, the refusal for a ledger on the move, the spend's
// masked log lines and its rollback, two partial refunds at one
// instant, the farm's own grants, and the pure helpers the pages use.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import terms from "../data/delivery.json" with { type: "json" };
import {
  balanceNote, useCreditLabel,
} from "../assets/scripts/order/lib/balance-words.mjs";
import { balancesUsed } from "../assets/scripts/order/lib/balances.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { refundOrder } from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  paidWithLine,
} from "../assets/scripts/order/lib/paid-with.mjs";
import {
  MOVING, balanceMoved, readUse, settleBalances, spendBalances,
} from "../netlify/functions/lib/balance-spend.mjs";
import { tellGrants } from "../netlify/functions/lib/credit-notice.mjs";
import * as sample from "../netlify/functions/lib/library.mjs";
import { squareKey } from "../netlify/functions/lib/square-key.mjs";
import { fulfillment } from "../netlify/functions/lib/square-shapes.mjs";
import {
  farmOrderPlaced, orderConfirmed,
} from "../netlify/functions/lib/templates.mjs";
import {
  GIFT_CARD, creditBalance, creditKey, getLedger, grantCredit,
  grantGiftCard, heldBy, markTold, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { saveOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { capture } from "./merge-rerun-setup.mjs";

const TZ = terms.timeZone;
const now = instant("2026-11-02", 9, 0, TZ);
const EMAIL = "pat@example.com";
const FROM = { group: "vff", round: "2026-10-25", kind: "host" };

const post = async (stores, payload, headers = {}) => {
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      idempotencyKey: "0f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f",
      payment: { method: "card" }, ...payload,
    }),
  }), { stores, now, env: { SQUARE_ENV: "fake" }, sleep: async () => {} });

  return { status: res.status, data: await res.json() };
};

const signedIn = async (stores) => {
  const session = await createSession(stores, EMAIL, { now });

  return { cookie: `nff_session=${session.id}` };
};

describe("the request's use", () => {
  it("takes an absent use as neither, and booleans as given", () => {
    assert.deepEqual(readUse(undefined), { credit: false, giftCard: false });
    assert.deepEqual(readUse({ giftCard: true }),
      { credit: false, giftCard: true });
    assert.deepEqual(readUse({ credit: true, giftCard: false }),
      { credit: true, giftCard: false });
  });

  it("refuses any other shape", () => {
    for (const bad of [null, true, "credit", [], { credit: "yes" },
      { credit: 1 }, { credit: true, cash: true }]) {
      assert.equal(readUse(bad), null, JSON.stringify(bad));
    }
  });

  it("answers a bad use with a 422 before anything is priced", async () => {
    const { status, data } = await post(testStores(),
      { use: { credit: "yes" } });

    assert.equal(status, 422);
    assert.equal(data.errors.payment, "Choose which balance to use.");
  });

  it("asks a signed-out customer to sign in to use a balance", async () => {
    const { status, data } = await post(testStores(),
      { use: { giftCard: true } });

    assert.equal(status, 422);
    assert.equal(data.errors.payment, "Sign in to use your balance.");
  });
});

describe("a ledger moving to a new address", () => {
  it("refuses the order with words the customer can act on", async () => {
    const stores = testStores();

    await grantGiftCard(stores, EMAIL, { amount: 2500, card: "GC-1", now });
    await stores.customers.set(creditKey(EMAIL), {
      ...(await getLedger(stores, EMAIL)), movingTo: "new@example.com",
    });

    const { status, data } = await post(stores,
      { use: { giftCard: true } }, await signedIn(stores));

    assert.equal(status, 422);
    assert.equal(data.errors.payment, MOVING);
  });
});

describe("the spend", () => {
  it("logs each kind it spends with the account masked", async (t) => {
    const stores = testStores();
    const lines = capture(t);

    await grantCredit(stores, EMAIL, {
      amount: 1000, from: FROM, now, timeZone: TZ,
    });
    await grantGiftCard(stores, EMAIL, { amount: 2500, card: "GC-1", now });
    await spendBalances(stores, {
      creditFrom: EMAIL, totals: { credit: 1000, giftCard: 2000 },
    }, { id: "O1", now });

    const spent = lines.filter((l) => l.includes("credit.spent"))
      .map((l) => JSON.parse(l));

    assert.deepEqual(spent.map((l) => [l.kind, l.amount]),
      [["credit", 1000], [GIFT_CARD, 2000]]);
    for (const l of spent) assert.equal(l.account, maskEmail(EMAIL));
    assert.ok(!lines.some((l) => l.includes(EMAIL)), "no full address");
  });

  it("puts store credit back when the gift card falls short", async () => {
    const stores = testStores();

    await grantCredit(stores, EMAIL, {
      amount: 1000, from: FROM, now, timeZone: TZ,
    });
    await grantGiftCard(stores, EMAIL, { amount: 500, card: "GC-1", now });
    await assert.rejects(spendBalances(stores, {
      creditFrom: EMAIL, totals: { credit: 1000, giftCard: 2000 },
    }, { id: "O1", now }));

    const ledger = await getLedger(stores, EMAIL);

    assert.equal(heldBy(ledger, "O1"), 0);
    assert.equal(heldBy(ledger, "O1", GIFT_CARD), 0);
    assert.equal(await creditBalance(stores, EMAIL, now), 1000);
  });
});

describe("two partial refunds at one instant", () => {
  it("each goes back on the ledger", async () => {
    const stores = testStores();
    const at = now.toISOString();

    await grantCredit(stores, EMAIL, {
      amount: 1000, from: FROM, now, timeZone: TZ,
    });
    await spendCredit(stores, EMAIL, { orderId: "R1", amount: 1000, now });
    await saveOrder(stores, {
      id: "R1", status: "paid", submittedAt: at, paidAt: at,
      customer: { name: "Pat Example", email: EMAIL, phone: "" },
      creditFrom: EMAIL,
      lines: [{ sku: "NFF-CHK-EGG-LG", label: "Eggs", qty: 1,
        unitPrice: 10, lineTotal: 10 }],
      totals: { subtotal: 1000, discountAmount: 0, deliveryFee: 0,
        credit: 1000, total: 0 },
      fulfilment: { method: "onfarm", date: "2026-11-04",
        onfarm: { window: "morning", phone: "4015550100" } },
      payments: [{ via: "credit", method: "credit", amount: 1000, at }],
    }, now);

    await refundOrder(stores, "R1", { now, env: {}, amount: 300 });
    const order = await refundOrder(stores, "R1", {
      now, env: {}, amount: 300,
    });

    assert.equal(order.refunds.length, 2);
    assert.equal(await creditBalance(stores, EMAIL, now), 600);
  });
});

describe("the farm's own grants", () => {
  it("are kept apart by their moment, and marked told once", async () => {
    const stores = testStores();
    const from = { kind: "farm", reason: "late" };
    const later = new Date(now.getTime() + 1000);

    await grantCredit(stores, EMAIL, { amount: 500, from, now, timeZone: TZ });
    await grantCredit(stores, EMAIL, {
      amount: 700, from, now: later, timeZone: TZ,
    });
    assert.equal(await creditBalance(stores, EMAIL, later), 1200);

    const [first] = (await getLedger(stores, EMAIL)).entries;

    await markTold(stores, EMAIL, first.id, now);
    await markTold(stores, EMAIL, first.id, later);

    const told = (await getLedger(stores, EMAIL)).entries
      .map((e) => e.toldAt || null);

    assert.deepEqual(told, [now.toISOString(), null]);
  });
});

describe("the page's sums and words", () => {
  it("lets gift card money pay the fees, never store credit", () => {
    const both = { credit: true, giftCard: true };

    assert.deepEqual(balancesUsed({
      products: 5000, fees: 800, credit: 9000, giftCard: 9000, use: both,
    }), { credit: 5000, giftCard: 800, fee: 800 });
    assert.deepEqual(balancesUsed({
      products: 5000, fees: 800, credit: 9000, giftCard: 9000, use: null,
    }), { credit: 0, giftCard: 0, fee: 0 });
  });

  it("says when only part of the store credit expires first", () => {
    const expires = [{ amount: 1200, expiresAt: "2027-01-01T04:59:59Z" }];

    assert.equal(useCreditLabel(1200, expires, TZ),
      "Use store credit ($12, expires December 31, 2026)");
    assert.equal(useCreditLabel(4500, expires, TZ),
      "Use store credit ($45, $12 of it expires December 31, 2026)");
    assert.equal(balanceNote(4200, 5200),
      "$42 of your balance comes off. $52 to pay.");
    assert.equal(balanceNote(5500, 0),
      "Your balance covers this order: $55, nothing to pay.");
  });
});

// Raised by the reviews of the built step (2026-12-15).
describe("after the reviews", () => {
  it("names the balance on the alert line, not over its kind", async (t) => {
    const lines = capture(t);

    await settleBalances(testStores(), {
      id: "O1", creditFrom: EMAIL, totals: { giftCard: 500 },
    }, { env: {}, mail: async () => ({ id: "m" }), now });

    const raised = lines.map((l) => JSON.parse(l))
      .find((l) => l.event === "alert");

    assert.equal(raised.kind, "credit.unspent");
    assert.equal(raised.balance, GIFT_CARD);
  });

  it("notes on the Square order the fees a gift card paid", () => {
    const flags = { zipUnlisted: false };
    const order = sample.order({
      flags, totals: { ...sample.order().totals, giftCard: 9900,
        giftCardFee: 500, total: 0 },
    });

    assert.match(JSON.stringify(fulfillment(order)),
      /gift card paid \$5 of the fees/);
    assert.doesNotMatch(JSON.stringify(fulfillment(sample.order({ flags }))),
      /gift card paid/);
  });

  it("lists store credit, then gift card, then the money", () => {
    assert.equal(paidWithLine([
      { via: "square", method: "card", brand: "VISA", last4: "4242" },
      { via: "giftcard", method: "giftcard" },
      { via: "credit", method: "credit" },
    ]), "Store credit, then Gift card, then Visa ending 4242");
  });

  it("tells a covered pickup its time is set", () => {
    const covered = sample.pickup({
      totals: { ...sample.order().totals, giftCard: 9400, total: 0 },
      payments: [{ via: "giftcard", method: "giftcard", amount: 9400 }],
    });

    assert.match(orderConfirmed(covered, { links: {} }).text,
      /Your pick-up time is set, and your order is confirmed\./);
  });

  it("gives the farm the total before the balances", () => {
    const covered = sample.order({
      totals: { ...sample.order().totals, giftCard: 9400, total: 0 },
    });

    assert.match(farmOrderPlaced(covered, { links: {} }).subject,
      /: \$94, /);
  });

  it("sends Square a long key as a digest, keeping a short one", () => {
    const long = "edit-0f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f-2-0";

    assert.equal(squareKey("refund-A-1", "refund"), "refund-A-1-refund");
    assert.ok(squareKey(long, "refund").length <= 45);
    assert.equal(squareKey(long, "refund"), squareKey(long, "refund"));
    assert.notEqual(squareKey(long, "refund"),
      squareKey(`${long}x`, "refund"));
  });

  it("says a balance moved only when the balances explain the total",
    () => {
      const use = { giftCard: true };

      assert.match(balanceMoved({
        use, claimed: 2500, total: 5500, plenty: () => 2500,
      }), /^Your gift card balance changed since this page loaded\./);
      assert.equal(balanceMoved({
        use, claimed: 2500, total: 5500, plenty: () => 3000,
      }), null);
      assert.equal(balanceMoved({
        use: { credit: false }, claimed: 2500, total: 5500,
        plenty: () => 0,
      }), null);
    });

  it("never tells a grant stored with no toldAt field", async () => {
    const stores = testStores();
    const sent = [];

    await grantCredit(stores, EMAIL, {
      amount: 500, from: FROM, now, timeZone: TZ,
    });

    const ledger = await getLedger(stores, EMAIL);

    await stores.customers.set(creditKey(EMAIL), {
      ...ledger, entries: ledger.entries.map((e) => Object.fromEntries(
        Object.entries(e).filter(([field]) => field !== "toldAt"))),
    });
    assert.equal(await tellGrants(stores, EMAIL, {
      now, env: {}, mail: async (m) => { sent.push(m); return {}; },
    }), 0);
    assert.deepEqual(sent, []);
  });
});
