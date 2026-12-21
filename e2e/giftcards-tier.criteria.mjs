// Criteria tests for #1090 (Confirm bulk discounts never touch gift
// cards), from its "Done when" list. One test per box, named for it.
// The third box asks James what else he wants worked out, which no test
// can check.
//
// The boxes ask for a staging cart. These run against whatever site
// Playwright's baseURL names, so `bin/nff e2e` on staging walks the
// boxes as written, and the local build checks the same page. The name
// keeps this file out of the Playwright run, which takes *.spec.mjs,
// until it is renamed to giftcards-tier.spec.mjs. Written by the test
// author, before anyone runs it. What each test expects is the
// contract.
//
// No order is sent: each test fills the cart and reads it. The tiers
// come from data/delivery.json for today, through the same `moneyOn` as
// the page, so the figures hold when the $50 tier ends on 2027-01-01.
// Wings are $10 and every tier is a multiple of $10.
//
// Hooks: the gift card dialog's as e2e/giftcards-cart.spec.mjs uses
// them, the cart's totals as OrderPage names them, and the tier badges
// as [data-badge='tier-<threshold>'] with `data-on`.

import { TODAY, moneyFor } from "./support/money-day.mjs";
import { OrderPage, expect, test, unfoldCart } from "./support/order.mjs";

const XL = { width: 1440, height: 900 };
const WINGS = 10;
const CARD = 50;

const { bulkTiers: TIERS } = moneyFor(TODAY);
const FIRST = TIERS[0];

const dollars = (n) => `$${n}`;
const badge = (order, tier) => order.cart
  .locator(`[data-badge='tier-${tier.threshold}']`);

// The highest tier `subtotal` reaches, or none.
const reached = (subtotal) => [...TIERS].reverse()
  .find((t) => subtotal >= t.threshold);

const openPage = async (page, cart) => {
  const order = new OrderPage(page);

  await page.setViewportSize(XL);
  await order.open(cart);

  return order;
};

// A printed card of `amount` dollars, set up in the dialog and saved.
const addCard = async (page, amount) => {
  const dialog = page.locator("[data-gift-dialog]");

  await page.locator("[data-buy-gift-card]").click();
  await expect(dialog).toBeVisible();
  await dialog.locator("[data-gift-by][value='print']").check();
  await dialog.locator("[data-gift-to]").fill("Sam Example");
  await dialog.locator("[data-gift-amount]").fill(String(amount));
  await dialog.locator("[data-gift-save]").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-cart-gift-line]")).toHaveCount(1);
};

const showCart = async (order) => {
  if (await order.cart.getAttribute("data-fold") === "closed") {
    await unfoldCart(order);
  }
};

test.describe("bulk discounts and gift cards (#1090)", () => {
  test("1. A staging cart with food just under a bulk tier and a gift " +
    "card that would carry the total over it shows no bulk discount, and " +
    "the tier badge stays unlit", async ({ page }) => {
    const food = FIRST.threshold - WINGS;
    const order = await openPage(page, { wings: food / WINGS });

    await showCart(order);
    await expect(order.subtotal).toHaveText(dollars(food));
    await expect(badge(order, FIRST)).toHaveAttribute("data-on", "false");

    await addCard(page, CARD);
    await showCart(order);
    expect(food + CARD, "the card would carry the cart over the tier")
      .toBeGreaterThanOrEqual(FIRST.threshold);
    await expect(order.discountRow).toBeHidden();
    await expect(badge(order, FIRST)).toHaveAttribute("data-on", "false");
    await expect(order.total).toHaveText(dollars(food + CARD));
  });

  test("2. A staging cart with food over a tier and a gift card takes the " +
    "discount off the food only", async ({ page }) => {
    const food = FIRST.threshold;
    const tier = reached(food);
    const counted = reached(food + CARD);
    const order = await openPage(page, { wings: food / WINGS });

    await addCard(page, CARD);
    await showCart(order);

    // The discount is the food's tier, at its amount off. With the card
    // counted the cart would reach a higher tier, so its badge stays
    // unlit.
    expect(counted.threshold, "the card would reach a higher tier")
      .toBeGreaterThan(tier.threshold);
    await expect(order.discountRow).toBeVisible();
    await expect(order.discountLabel)
      .toHaveText(`Bulk discount (${dollars(tier.threshold)}+)`);
    await expect(order.discount).toHaveText(`−${dollars(tier.off)}`);
    await expect(badge(order, tier)).toHaveAttribute("data-on", "true");
    await expect(badge(order, counted)).toHaveAttribute("data-on", "false");

    // The card is whole: the food less its tier, plus the card's amount.
    await expect(order.total).toHaveText(dollars(food - tier.off + CARD));
  });
});
