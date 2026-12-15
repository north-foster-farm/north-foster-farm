// The order page's gift cards, for e2e/giftcards-cart-2.spec.mjs: the
// dialog's hooks, a card set up through it, and the page's today. The
// hooks are the contract's: [data-buy-gift-card] opens
// [data-gift-dialog], and each card in the cart is a
// [data-cart-gift-line].

import { today } from "../../assets/scripts/order/lib/zoned.mjs";
import { OrderPage, expect, unfoldCart } from "./order.mjs";

export const GIFT = {
  buy: "[data-buy-gift-card]",
  dialog: "[data-gift-dialog]",
  amount: "[data-gift-amount]",
  to: "[data-gift-to]",
  email: "[data-gift-email]",
  message: "[data-gift-message]",
  on: "[data-gift-on]",
  anonymous: "[data-gift-anonymous]",
  save: "[data-gift-save]",
  error: "[data-gift-error]",
  line: "[data-cart-gift-line]",
};

const TZ = "America/New_York";

// /order/ at `size`, and the page's today, the functions' clock.
// -> { order, day }
export const orderPage = async (page, size = { width: 1440, height: 900 }) => {
  const order = new OrderPage(page);
  const dates = page.waitForResponse((r) => r.url().includes("/api/dates")
    && r.ok());

  await page.setViewportSize(size);
  await order.open();

  return { order, day: today(new Date((await (await dates).json()).now), TZ) };
};

// The dialog filled with `card` and saved. `card.by` is "email" or
// "print"; the rest is typed as given.
export const fillGift = async (page, card) => {
  const dialog = page.locator(GIFT.dialog);
  const typed = [
    ["to", card.to], ["email", card.email], ["amount", card.amount],
    ["message", card.message], ["on", card.on],
  ].filter(([, value]) => value !== undefined);

  await page.locator(GIFT.buy).click();
  await expect(dialog).toBeVisible();
  await dialog.locator(`[data-gift-by][value='${card.by}']`).check();
  if (card.anonymous) await dialog.locator(GIFT.anonymous).check();
  for (const [field, value] of typed) {
    await dialog.locator(GIFT[field]).fill(value);
  }
  await dialog.locator(GIFT.save).click();

  return dialog;
};

// A card the dialog takes: it closes on a new cart line.
export const giftAdded = async (page, card) => {
  const before = await page.locator(GIFT.line).count();

  await expect(await fillGift(page, card)).toBeHidden();
  await expect(page.locator(GIFT.line)).toHaveCount(before + 1);
};

export const cartShown = async (order) => {
  if (await order.cart.getAttribute("data-fold") === "closed") {
    await unfoldCart(order);
  }
};

// The control that has focus, as the page leaves it.
export const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;

  return {
    body: !el || el === document.body,
    shown: !!el && el.checkVisibility(),
    control: !!el && el.matches("button, a[href], input, select, " +
      "textarea, [tabindex]"),
    name: el ? el.getAttribute("aria-label") || el.textContent.trim() : "",
    inLine: !!el && !!el.closest("[data-cart-gift-line]"),
    lineText: el && el.closest("[data-cart-gift-line]")
      ? el.closest("[data-cart-gift-line]").textContent : "",
  };
});
