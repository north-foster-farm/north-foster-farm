// Criteria tests for gift cards, step 4 (cards in the cart), the fix
// round after the reviews: criterion 2's two additions, the page's
// side of criterion 19, and criterion 20, all of which a browser
// proves. The server's side is test/giftcards-cart-2.test.mjs, under
// the same names.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Every test drives the page alone: an order the page
// sends is caught in the browser, the account page reads canned
// answers (support/account-page.mjs), and the page's clock is moved by
// changing the `now` that /api/dates answers. The accessible names of a
// card line's buttons are the approved copy deck's ("Edit gift card
// for Sam Lee", "Remove gift card for Sam Lee from your cart").

import { addDays } from "../assets/scripts/order/lib/zoned.mjs";
import { PAID, openAccount, shown } from "./support/account-page.mjs";
import {
  GIFT, cartShown, fillGift, focused, giftAdded, orderPage,
} from "./support/gift-cart.mjs";
import { expect, test, uniqueEmail } from "./support/order.mjs";

const PHONE = { width: 390, height: 844 };
const DAY_MS = 86_400_000;

// "2026-11-15" -> "November 15", as a card line writes its send day.
const monthDay = (day) => new Date(`${day}T12:00:00Z`)
  .toLocaleDateString("en-US", { month: "long", day: "numeric",
    timeZone: "UTC" });

// Every element of `locator` that clips its own text.
const clipped = (locator) => locator.evaluate((root) => [root,
  ...root.querySelectorAll("*")].filter((el) => {
  const style = getComputedStyle(el);
  const hides = ["hidden", "clip"].includes(style.overflowX)
    || style.textOverflow === "ellipsis";

  return hides && el.scrollWidth > el.clientWidth + 1;
}).map((el) => el.textContent.trim()));

// --- 20 ---------------------------------------------------------------

const REFUSAL = "Messages can't hold a link. Please take it out.";

// Whether `el` sits at the gift cards: in a card line, the dialog, or
// the section that sells them.
const atTheCards = (el) => {
  const section = document.querySelector("[data-buy-gift-card]")
    .closest("section, fieldset");

  return !!el.closest("[data-cart-gift-line], [data-gift-dialog]")
    || (!!section && section.contains(el));
};

// The server refuses a card: the page shows its words at the cards.
const serverRefusal = async (page, order, day) => {
  await giftAdded(page, {
    by: "email", amount: "50", to: "Robin Example",
    email: "robin@example.com", on: addDays(day, 1),
  });
  await page.route("**/api/orders", (route) => (route.request().method()
    === "POST"
    ? route.fulfill({ status: 422, json: { errors: { giftCard: REFUSAL } } })
    : route.fallback()));
  await order.contact({ email: uniqueEmail("giftcard-refused") });
  await order.openCard();
  await order.card();
  await order.submit.click();

  const said = page.getByText(REFUSAL);

  await expect(said).toBeVisible();
  expect(await said.evaluate(atTheCards), "shown at the gift cards")
    .toBe(true);
  await page.unroute("**/api/orders");
};

// Two days on, the saved card's send day has passed: its line says so
// and offers the fix.
const sendDayPassed = async (page, order) => {
  await page.route("**/api/dates*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const later = new Date(new Date(json.now).getTime() + 2 * DAY_MS);

    await route.fulfill({ response, json: { ...json, now: later
      .toISOString() } });
  });
  await page.reload();
  await cartShown(order);

  const line = page.locator(GIFT.line);

  await expect(line).toHaveCount(1);
  await expect(line).toContainText(/passed/i);
  await expect(line.locator("[data-gift-edit]")).toBeVisible();
  await expect(line.locator("[data-gift-edit]")).toBeEnabled();
};

// The dialog's error is tied to its field.
const errorTiedToField = async (page) => {
  const dialog = await fillGift(page, {
    by: "print", amount: "0", to: "Sam Example",
  });
  const amount = dialog.locator(GIFT.amount);

  await expect(amount).toHaveAttribute("aria-invalid", "true");

  const [first] = String(await amount.getAttribute("aria-describedby"))
    .split(/\s+/);
  const error = page.locator(`[id='${first}']`);

  await expect(error, "the amount names its error").toBeVisible();
  await expect(error).not.toBeEmpty();
  await amount.fill("25");
  await dialog.locator(GIFT.save).click();
  await expect(dialog).toBeHidden();
};

// Each line's buttons say which card.
const buttonsNamed = async (page, order) => {
  await cartShown(order);
  await expect(page.getByRole("button", {
    name: "Edit gift card for Sam Example",
  })).toBeVisible();
  await expect(page.getByRole("button", {
    name: "Remove gift card for Sam Example from your cart",
  })).toBeVisible();
};

// A 21st card is refused by the dialog itself.
const twentyFirstRefused = async (page) => {
  const held = await page.locator(GIFT.line).count();

  for (let i = held; i < 20; i += 1) {
    await giftAdded(page, { by: "print", amount: "5", to: `Card ${i}` });
  }

  const dialog = await fillGift(page, {
    by: "print", amount: "5", to: "Card 21",
  });

  await expect(dialog.locator(GIFT.error)).toBeVisible();
  await expect(dialog.locator(GIFT.error)).toContainText("20");
  await expect(page.locator(GIFT.line)).toHaveCount(20);
};

test.describe("gift cards in the cart, the fix round (#1029, step 4)", () => {
  test("2. Each card set up is its own cart line, showing its amount and " +
    "where it goes, and can be edited and removed.", async ({ page }) => {
    const { order, day } = await orderPage(page, PHONE);
    const on = addDays(day, 40);

    // A long line wraps and stays whole. The cart names the recipient
    // alone, with no send day or giver (the owner's sign-off,
    // 2026-12-16).
    await giftAdded(page, {
      by: "email", anonymous: true, amount: "50", on,
      to: "Robin Alexandra Example-Longfellow Whitmore",
      email: "robin.alexandra.example.longfellow@example.com",
    });
    await cartShown(order);

    const long = page.locator(GIFT.line).first();

    await expect(long.locator("[data-gift-what]")).toHaveText(
      "Gift card, to Robin Alexandra Example-Longfellow Whitmore");
    await expect(long).not.toContainText(monthDay(on));
    await expect(long).not.toContainText("from an anonymous gifter");
    expect(await clipped(long), "nothing in the line cut off").toEqual([]);

    // Focus after Edit stays on that card; after Remove, on a control.
    await giftAdded(page, { by: "print", amount: "25", to: "Kit Example" });

    const kit = page.locator(GIFT.line).filter({ hasText: "Kit Example" });

    await kit.locator("[data-gift-edit]").click();
    await page.locator(GIFT.dialog).locator(GIFT.amount).fill("30");
    await page.locator(GIFT.dialog).locator(GIFT.save).click();
    await expect(page.locator(GIFT.dialog)).toBeHidden();
    expect(await focused(page), "after Edit").toMatchObject({
      body: false, shown: true, control: true, inLine: true,
    });
    expect((await focused(page)).lineText).toContain("Kit Example");

    await kit.locator("[data-gift-remove]").click();
    await expect(page.locator(GIFT.line)).toHaveCount(1);
    expect(await focused(page), "after Remove").toMatchObject({
      body: false, shown: true, control: true,
    });
  });

  test("19. What the customer and the farm are told about an order with " +
    "cards is right.", async ({ page, context, baseURL }) => {
    // The cart of cards alone has a "Gift cards" row, not "Subtotal $0".
    const { order, day } = await orderPage(page);
    const far = addDays(day, 300);

    await giftAdded(page, {
      by: "email", amount: "50", to: "Robin Example",
      email: "robin@example.com", on: far,
    });
    await giftAdded(page, { by: "print", amount: "25", to: "Sam Example" });
    await cartShown(order);
    await expect(order.cart).toContainText(/Gift cards\s*\$75\b/);
    await expect(order.cart).not.toContainText(/Subtotal\s*\$0(?![\d.])/);

    // A send day months out is written with its year.
    await expect(page.locator(GIFT.line).filter({ hasText: "Robin" }))
      .toContainText(far.slice(0, 4));

    // The account page: a card line has no "order again" link and no
    // return checkbox.
    const card = {
      giftCard: {
        amount: 5000, by: "email", to: "Robin Example",
        email: "robin@example.com", on: "2026-09-26",
      },
      card: "2026-001", name: "Gift card No. 2026-001",
      label: "Gift card No. 2026-001", qty: 1, unitPrice: 50, lineTotal: 50,
    };
    const withCard = {
      ...PAID, id: "NFF-2610-QA88", lines: [PAID.lines[0], card],
      totals: { ...PAID.totals, subtotal: 1400, giftCards: 5000,
        total: 6400 },
      payments: [{ ...PAID.payments[0], amount: 6400 }],
    };

    await openAccount(page, { context, baseURL }, { orders: [withCard] });
    await page.goto("/account/#orders");
    await shown(page);

    const orderCard = page.locator(`#order-${withCard.id}`);
    const cardLine = orderCard.locator("[data-out='lines'] li")
      .filter({ hasText: "Gift card" });

    await expect(cardLine).toHaveCount(1);
    await expect(cardLine.locator("a:visible")).toHaveCount(0);
    await orderCard.getByRole("button", { name: "Report a problem" }).click();
    await expect(orderCard.locator("[data-items] label")).toHaveCount(1);
    await expect(orderCard.locator("[data-items]"))
      .not.toContainText("Gift card");
  });

  test("20. Every refusal about a card reaches the customer, on the field " +
    "it is about.", async ({ page }) => {
    const { order, day } = await orderPage(page);

    await serverRefusal(page, order, day);
    await sendDayPassed(page, order);
    await errorTiedToField(page);
    await buttonsNamed(page, order);
    await twentyFirstRefused(page);
  });
});
