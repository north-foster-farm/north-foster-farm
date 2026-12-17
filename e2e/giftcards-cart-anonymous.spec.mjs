// Criteria test for gift cards, step 4 (cards in the cart), criterion
// 15, the part a browser proves: the dialog's choice to send a card
// anonymously, and the card lines the page sends with it. The rest is
// test/giftcards-cart-anonymous.test.mjs, under the same name.
//
// Written before the implementation, by a different agent. What it
// expects is the contract. Hooks from the contract: [data-gift-anonymous]
// is a checkbox in [data-gift-dialog]. Checked, it leaves
// [data-gift-by] and [data-gift-message] as they are, the message
// still optional, and the card line goes as `{ giftCard: { amount,
// anonymous: true, by, to, email, message, on } }`. The order the page
// sends is caught in the browser before it reaches the server.

import { OrderPage, expect, test, uniqueEmail } from "./support/order.mjs";

const XL = { width: 1440, height: 900 };
const DIALOG = "[data-gift-dialog]";
const ANONYMOUS = "[data-gift-anonymous]";
const LINE = "[data-cart-gift-line]";
const MESSAGE = "Enjoy the eggs this winter";

// One anonymous card by email, set up whole and saved.
const addAnonymous = async (page, { to, email, amount, message }) => {
  await page.locator("[data-buy-gift-card]").click();

  const dialog = page.locator(DIALOG);

  await expect(dialog).toBeVisible();
  await dialog.locator(ANONYMOUS).check();
  // How it travels and the message are still the buyer's to give.
  await expect(dialog.locator("[data-gift-by][value='email']")).toBeEnabled();
  await dialog.locator("[data-gift-by][value='email']").check();
  await dialog.locator("[data-gift-to]").fill(to);
  await dialog.locator("[data-gift-email]").fill(email);
  await dialog.locator("[data-gift-amount]").fill(amount);
  if (message) {
    await expect(dialog.locator("[data-gift-message]")).toBeEditable();
    await dialog.locator("[data-gift-message]").fill(message);
  }
  await dialog.locator("[data-gift-save]").click();
  await expect(dialog).toBeHidden();
};

test.describe("gift cards in the cart (#1029, step 4)", () => {
  test("15. A buyer can send a gift card anonymously. The dialog has a " +
    "choice to send it anonymously. With it chosen, the recipient's " +
    "email and the printed card name the giver as \"an anonymous " +
    "gifter\", and neither they nor the card's record hold the buyer's " +
    "name, email address or any other detail of the buyer. A message " +
    "stays optional, as for any card, and an anonymous card with a " +
    "message carries it. A card with no message, anonymous or not, says " +
    "in its place that they have received a North Foster Farm gift card " +
    "and how to redeem it. The buyer's own receipt and order are " +
    "unchanged, and the farm can still trace the card to its order.",
  async ({ page }) => {
    const order = new OrderPage(page);

    await page.setViewportSize(XL);
    await order.open();

    // One with a message and one without: the message stays optional.
    await addAnonymous(page, {
      to: "Robin Example", email: "robin@example.com", amount: "50",
      message: MESSAGE,
    });
    await addAnonymous(page, {
      to: "Lee Example", email: "lee@example.com", amount: "25",
    });

    const lines = page.locator(LINE);

    // The cart names the recipient alone, anonymous or not (the owner's
    // sign-off, 2026-12-16).
    await expect(lines.locator("[data-gift-what]")).toHaveText([
      "Gift card, to Robin Example", "Gift card, to Lee Example",
    ]);

    // The card lines the page sends, kept and stopped in the browser.
    const sent = [];

    await page.route("**/api/orders", async (route) => {
      const request = route.request();
      const isOrder = request.method() === "POST";

      if (isOrder) sent.push(request.postDataJSON());
      await (isOrder ? route.abort() : route.fallback());
    });
    await order.contact({ email: uniqueEmail("anonymous") });
    await order.openCard();
    await order.card();
    await order.submit.click();
    await expect.poll(() => sent.length, "the order was sent").toBe(1);

    const [withMessage, without] = sent[0].lines
      .filter((l) => l.giftCard).map((l) => l.giftCard);

    expect(withMessage).toMatchObject({
      amount: 50, anonymous: true, by: "email", to: "Robin Example",
      email: "robin@example.com", message: MESSAGE,
    });
    expect(without).toMatchObject({
      amount: 25, anonymous: true, by: "email", to: "Lee Example",
      email: "lee@example.com",
    });
    expect([undefined, null, ""], "no message").toContain(without.message);
  });
});
