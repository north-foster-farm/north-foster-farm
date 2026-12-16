// Criteria tests for #1066 (gift cards in the cart: follow-ups from
// the last reviews): the account page's side of criterion 36, which a
// browser proves. The server's side is test/giftcards-cart-5.test.mjs,
// under the same name.
//
// Written before the fix, by a different agent. What the test expects
// is the contract. The account page reads canned answers
// (support/account-page.mjs). Its reading, for the coordinator: a held
// card's line carries `held: true`, as the paid answer marks it, and a
// sent one `giftCard.sentAt`.

import { PAID, openAccount, shown } from "./support/account-page.mjs";
import { expect, test } from "./support/order.mjs";

const SHOWN = /\b[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}\b/;

// An order of one emailed card, sold on October 6, as the account's
// orders answer it, its line's fields over Robin's.
const cardOrder = (id, over) => ({
  ...PAID,
  id,
  status: "paid",
  lines: [{
    giftCard: {
      amount: 5000, by: "email", to: "Robin Example",
      email: "robin@example.com", on: "2026-10-06",
      ...over.giftCard,
    },
    card: "2026-006", name: "Gift card No. 2026-006",
    label: "Gift card No. 2026-006", qty: 1, unitPrice: 50, lineTotal: 50,
    ...over.line,
  }],
  fulfilment: { method: "email" },
  totals: { subtotal: 0, discountAmount: 0, deliveryFee: 0,
    giftCards: 5000, total: 5000 },
  payments: [{ ...PAID.payments[0], amount: 5000 }],
  canCancel: false,
  canChange: false,
});
const HELD = cardOrder("NFF-2610-QA92", { line: { held: true } });
const SENT = cardOrder("NFF-2610-QA93", {
  giftCard: { sentAt: "2026-10-07T14:00:00.000Z" },
});

test.describe("gift cards in the cart, follow-ups (#1066)", () => {
  test("36. The account page tells the truth about a held card.",
    async ({ page, context, baseURL }) => {
      await openAccount(page, { context, baseURL }, { orders: [HELD, SENT] });
      await page.goto("/account/#orders");
      await shown(page);

      const lineIn = (order) => page.locator(`#order-${order.id}`)
        .locator("[data-out='lines'] li").filter({ hasText: "Gift card" });
      const held = lineIn(HELD);

      await expect(held).toContainText("Robin Example");
      await expect(held).toContainText(/by email/i);
      await expect(held).toContainText(/check/i);
      await expect(held).not.toContainText(/October 6|today/i);
      await expect(held).not.toContainText(SHOWN);

      // Once sent, it reads as any sent card.
      await expect(lineIn(SENT)).toContainText(/sent/i);
      await expect(lineIn(SENT)).toContainText("October 7");
      await expect(lineIn(SENT)).not.toContainText(/check/i);
    });
});
