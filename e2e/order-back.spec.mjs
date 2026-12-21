// Criteria tests for #1088 (Order confirmation: Back returns to the
// order page, and a button does too), one per "Done when" box, named
// for it.
//
// On in every run since its rename from order-back.criteria.mjs
// (2026-12-21). Each test places one order against the fake payment
// drivers (#265), as placed-panel.spec.mjs does, and skips where they
// are not offered. Four orders in all, of the 12 per 10 minutes
// /api/orders allows.
//
// "The order page (the catalog)" reads as /order/ with its form and
// catalog showing and the placed panel gone. The button's words are
// James's to choose, so it is found by role (a button, or a link drawn
// as one) and by a name about going back to the order page or the
// catalog: the implementer may adapt the pattern to the words chosen,
// not what the test expects of the button once pressed.

import {
  OrderPage, expect, paymentFakes as fakes, placedList, placedRow, test,
  uniqueEmail,
} from "./support/order.mjs";

const ORDER_PAGE = /\/order\/(\?[^#]*)?(#.*)?$/;
const BACK_BUTTON = /back|order page|catalog|shop|order more|another order/i;

// Opens the home page first, so Back from the order page has a page
// before it to leave for, then places an on-farm order of one dozen
// eggs and waits for the placed panel.
const place = async (page, tag) => {
  const order = new OrderPage(page);

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await order.open({ eggs: 1 });
  await order.method("onfarm");
  await order.contact({ first: "Back", email: uniqueEmail(`back-${tag}`) });
  await order.firstDate("onfarm");
  await order.openCard();
  await order.card();

  const { status, body } = await order.pay();

  expect(status, JSON.stringify(body)).toBe(200);
  await expect(order.result).toBeVisible();

  return order;
};

// The order page as it shows before an order: the form and the catalog
// in view, the placed panel gone.
const onOrderPage = async (page, order) => {
  await expect(page).toHaveURL(ORDER_PAGE);
  await expect(page.locator("#order-form")).toBeVisible();
  await expect(page.locator("#order-catalog")).toBeVisible();
  await expect(order.result).toBeHidden();
};

// The panel's button back to the order page.
const backButton = (order) => order.result
  .getByRole("button", { name: BACK_BUTTON })
  .or(order.result.getByRole("link", { name: BACK_BUTTON }));

test.describe("#1088 back from the order confirmation", () => {
  test.beforeEach(async ({ request }) => {
    test.skip(!(await fakes(request)).square, "SQUARE_ENV is not fake here");
  });

  test("From the confirmation, the browser Back button returns to the " +
    "order page (the catalog), not the page before it",
  async ({ page }) => {
    const order = await place(page, "browser");

    await page.goBack({ waitUntil: "domcontentloaded" });
    await onOrderPage(page, order);
  });

  test("The confirmation shows a button that goes back to the order page",
    async ({ page }) => {
      const order = await place(page, "button");
      const button = backButton(order);

      await expect(button).toHaveCount(1);
      await expect(button).toBeVisible();
      await button.click();
      await onOrderPage(page, order);
    });

  test("Going back leaves the placed order alone: an empty cart, and no " +
    "way to submit it twice", async ({ page }) => {
    const order = await place(page, "twice");
    const posts = [];

    page.on("request", (r) => {
      if (r.url().includes("/api/orders") && r.method() === "POST") {
        posts.push(r.url());
      }
    });

    // Every way of trying again: the Pay button, if the page shows it
    // at all, and the cart's own button to checkout.
    const tryAgain = async () => {
      for (const button of [order.submit, order.next]) {
        if (await button.isVisible() && await button.isEnabled()) {
          await button.click();
        }
      }
      await page.waitForTimeout(2_000);
    };

    // An empty cart: no line with a quantity, the cart says so, and
    // the header's badge is gone.
    const emptyCart = async () => {
      const qtys = await page.locator("[data-qty]")
        .evaluateAll((inputs) => inputs.map((i) => Number(i.value) || 0));

      expect(qtys.filter((q) => q > 0)).toEqual([]);
      await expect(order.count).toHaveText("0 items");
      await expect(page.locator(".site-order [data-cart-badge]"))
        .toBeHidden();
    };

    await page.goBack({ waitUntil: "domcontentloaded" });
    await onOrderPage(page, order);
    await emptyCart();
    await tryAgain();
    // A reload neither brings the placed cart back from the draft nor
    // sends it again.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("#onfarm-date")).toBeEnabled();
    await emptyCart();
    await tryAgain();
    expect(posts).toEqual([]);
  });

  // Found in review (2026-12-21): a same-page link on the confirmation
  // fired popstate, which reloaded /order/ and wiped the confirmation.
  // The link followed is the page's own "Skip to main content" (#main),
  // the way a keyboard reaches it. Back may first undo the #main entry
  // and leave the confirmation in place, so it is pressed once more
  // when the confirmation still shows; either way it ends on a fresh
  // order page, never on the page before it.
  test("Following a same-page link on the confirmation keeps it on " +
    "screen, and Back from it still returns to the order page",
  async ({ page }) => {
    const order = await place(page, "hash");
    const number = placedRow(placedList(order.result, "Order summary"),
      "Order number").locator("strong");
    const placed = (await number.textContent()).trim();
    const skip = page.getByRole("link", { name: "Skip to main content" });

    expect(placed).not.toBe("");
    await skip.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#main$/);
    // Long enough for a popstate handler's reload to land.
    await page.waitForTimeout(2_000);
    await expect(order.result).toBeVisible();
    await expect(number).toHaveText(placed);

    await page.goBack({ waitUntil: "domcontentloaded" });
    if (await order.result.isVisible()) {
      await page.goBack({ waitUntil: "domcontentloaded" });
    }
    await onOrderPage(page, order);
  });
});
