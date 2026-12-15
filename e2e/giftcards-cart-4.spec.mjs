// Criteria tests for gift cards, step 4 (cards in the cart), the third
// fix round: the page's side of criteria 32 and 35, which a browser
// proves. The server's side is test/giftcards-cart-4.test.mjs, under
// the same names.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Criterion 32 places a real order against the fake
// payment drivers (#265), as placed-panel.spec.mjs does, and skips
// where they are not offered. Criterion 35 reads canned answers
// (support/account-page.mjs). Its reading, for the coordinator: a sent
// card's line carries `giftCard.sentAt`, the time its email went.

import { PAID, openAccount, shown } from "./support/account-page.mjs";
import { giftAdded, orderPage } from "./support/gift-cart.mjs";
import {
  expect, paymentFakes, test, uniqueEmail,
} from "./support/order.mjs";

const SHOWN = /\b[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}\b/;
const FARM_SENDS = /\b(?:we|we'll|we will|the farm)\b[^.]*\bsend/i;

// An order of one emailed card and nothing else, as the account's
// orders answer it, its card's fields over Robin's.
const cardOrder = (id, number, giftCard, over = {}) => ({
  ...PAID,
  id,
  lines: [{
    giftCard: {
      amount: 5000, by: "email", to: "Robin Example",
      email: "robin@example.com", ...giftCard,
    },
    card: number, name: `Gift card No. ${number}`,
    label: `Gift card No. ${number}`, qty: 1, unitPrice: 50, lineTotal: 50,
  }],
  fulfilment: { method: "email" },
  totals: { subtotal: 0, discountAmount: 0, deliveryFee: 0,
    giftCards: 5000, total: 5000 },
  payments: [{ ...PAID.payments[0], amount: 5000 }],
  canCancel: false,
  canChange: false,
  ...over,
});
const WAITING = cardOrder("NFF-2610-QA90", "2026-002", { on: "2026-11-01" },
  { status: "paid" });
const SENT = cardOrder("NFF-2610-QA91", "2026-003", {
  on: "2026-10-09", sentAt: "2026-10-09T13:00:00.000Z",
}, { status: "fulfilled" });

// The problem form, where the order offers one, asks nothing of items.
const problemFormAsksNoItems = async (orderCard) => {
  const report = orderCard.getByRole("button", { name: "Report a problem" });

  if (await report.count() === 0) return;
  await report.click();
  await expect(orderCard.getByText(/which items/i)).toHaveCount(0);
};

test.describe("gift cards in the cart, the third fix round (#1029, " +
  "step 4)", () => {
  test("32. Nobody is told a held card went today.", async ({
    page, request,
  }) => {
    test.skip(!(await paymentFakes(request)).square,
      "places an order against the fake payment drivers");

    const { order } = await orderPage(page);
    const inbox = uniqueEmail("held");

    // Six cards to one inbox: five go today and the sixth is held.
    for (let i = 0; i < 6; i += 1) {
      await giftAdded(page, {
        by: "email", amount: "10", to: "Robin Example", email: inbox,
      });
    }
    await order.contact({ email: uniqueEmail("held-buyer") });
    await order.openCard();
    await order.card();

    const { status, body } = await order.pay();

    expect(status, JSON.stringify(body)).toBe(200);
    await expect(order.result).toBeVisible();

    const cards = order.result.locator("li").filter({ hasText: "Gift card" });

    await expect(cards).toHaveCount(6);
    await expect(cards.filter({ hasText: /today/i })).toHaveCount(5);
    await expect(order.result).toContainText(FARM_SENDS);
  });

  test("35. The account's view of a card order says what was bought.",
    async ({ page, context, baseURL }) => {
      await openAccount(page, { context, baseURL }, {
        orders: [WAITING, SENT],
      });
      await page.goto("/account/#orders");
      await shown(page);

      const waiting = page.locator(`#order-${WAITING.id}`);
      const sent = page.locator(`#order-${SENT.id}`);
      const lineIn = (orderCard) => orderCard.locator("[data-out='lines'] li")
        .filter({ hasText: "Gift card" });

      await expect(lineIn(waiting)).toContainText("Robin Example");
      await expect(lineIn(waiting)).toContainText("November 1");
      await expect(lineIn(sent)).toContainText("Robin Example");
      await expect(lineIn(sent)).toContainText(/sent/i);
      await expect(lineIn(sent)).toContainText("October 9");
      for (const orderCard of [waiting, sent]) {
        await expect(lineIn(orderCard)).not.toContainText(SHOWN);
        await problemFormAsksNoItems(orderCard);
      }
    });
});
