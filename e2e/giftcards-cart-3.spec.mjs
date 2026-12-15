// Criteria tests for gift cards, step 4 (cards in the cart), the
// second fix round: the account page's side of criterion 28, which a
// browser proves. The server's side is test/giftcards-cart-3.test.mjs,
// under the same name.
//
// Written before the fix, by a different agent. What the test expects
// is the contract. The account page reads canned answers
// (support/account-page.mjs), so nothing is saved anywhere.

import { PAID, openAccount, shown } from "./support/account-page.mjs";
import { expect, test } from "./support/order.mjs";

// A fulfilled order of one emailed card and nothing else, as the
// account's orders answer it.
const CARDS_ONLY = {
  ...PAID,
  id: "NFF-2610-QA89",
  status: "fulfilled",
  lines: [{
    giftCard: {
      amount: 5000, by: "email", to: "Robin Example",
      email: "robin@example.com", on: "2026-09-26",
    },
    card: "2026-001", name: "Gift card No. 2026-001",
    label: "Gift card No. 2026-001", qty: 1, unitPrice: 50, lineTotal: 50,
  }],
  fulfilment: { method: "email" },
  totals: { subtotal: 0, discountAmount: 0, deliveryFee: 0,
    giftCards: 5000, total: 5000 },
  payments: [{ ...PAID.payments[0], amount: 5000 }],
  canCancel: false,
  canChange: false,
};

test.describe("gift cards in the cart, the second fix round (#1029, " +
  "step 4)", () => {
  test("28. An account with a card order can read its orders.", async ({
    page, context, baseURL,
  }) => {
    await openAccount(page, { context, baseURL }, { orders: [CARDS_ONLY] });
    await page.goto("/account/#orders");
    await shown(page);

    const orderCard = page.locator(`#order-${CARDS_ONLY.id}`);

    await expect(orderCard).toBeVisible();
    await expect(orderCard).toContainText("Gift card No. 2026-001");
    // Nothing leads to an empty cart: no Reorder, and no link to the
    // order page carrying none of its lines.
    const again = /reorder|add everything/i;

    await expect(orderCard.getByRole("link", { name: again }))
      .toHaveCount(0);
    await expect(orderCard.getByText("Reorder", { exact: true }))
      .toHaveCount(0);
  });
});
